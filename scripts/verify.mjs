import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket, { WebSocketServer } from "ws";
import {
  captureTabViaDirectCdp,
  findCdpTarget,
  probeDirectCdp,
  sendDirectCdpCommand,
} from "../server/cdp-fallback.mjs";
import {
  appendTrace,
  deleteFlow,
  getFlow,
  interpolateParams,
  listFlows,
  readRecentTraces,
  saveFlow,
} from "../server/flows.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "ag-chrome-v3-verify-"));
const tmpFlowsDir = path.join(tmpBase, "flows");
const tmpTracesDir = path.join(tmpBase, "traces");
const tmpUploadFile = path.join(tmpBase, "sample-upload.txt");
const tmpShotFile = path.join(tmpBase, "direct-cdp-shot.jpg");
fs.writeFileSync(tmpUploadFile, "antigravity-chrome-v3-upload-payload\n", "utf8");

const prevFlowsEnv = process.env.AG_CHROME_FLOWS_DIR;
const prevTracesEnv = process.env.AG_CHROME_TRACES_DIR;

let hubProc = null;
let mockCdpHttp = null;
let mockCdpWss = null;
let mockExt = null;
const spawnedClients = [];

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on("error", reject);
  });
}

async function startMockCdpServer() {
  const port = await getFreePort();
  const receivedCommands = [];
  const fakePngBase64 = Buffer.from("fake-cdp-screenshot-bytes").toString("base64");

  const targets = [
    {
      id: "TARGET_PAGE_1",
      type: "page",
      title: "Example Dashboard",
      url: "https://example.com/dashboard",
      webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/TARGET_PAGE_1`,
    },
    {
      id: "TARGET_PAGE_2",
      type: "page",
      title: "Billing Portal",
      url: "https://billing.example.com/invoices",
      webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/TARGET_PAGE_2`,
    },
    {
      id: "TARGET_BG_WORKER",
      type: "service_worker",
      title: "Worker",
      url: "https://example.com/sw.js",
    },
  ];

  const httpServer = http.createServer((req, res) => {
    if (req.url === "/json/version") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          Browser: "Chrome/135.0.0.0-mock",
          "Protocol-Version": "1.3",
        }),
      );
      return;
    }
    if (req.url === "/json/list" || req.url === "/json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(targets));
      return;
    }
    res.writeHead(404);
    res.end("Not found");
  });

  const wss = new WebSocketServer({ server: httpServer });
  wss.on("connection", (ws, req) => {
    const targetId = (req.url || "").split("/").pop();
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8"));
      receivedCommands.push({ targetId, method: msg.method, params: msg.params });
      if (msg.method === "Page.captureScreenshot") {
        ws.send(JSON.stringify({ id: msg.id, result: { data: fakePngBase64 } }));
        return;
      }
      if (msg.method === "Runtime.evaluate") {
        ws.send(
          JSON.stringify({
            id: msg.id,
            result: { result: { type: "string", value: `eval:${msg.params?.expression || ""}` } },
          }),
        );
        return;
      }
      ws.send(JSON.stringify({ id: msg.id, result: { echoed: msg.method, targetId } }));
    });
  });

  await new Promise((resolve, reject) => {
    httpServer.listen(port, "127.0.0.1", resolve);
    httpServer.once("error", reject);
  });

  return { port, httpServer, wss, receivedCommands, fakePngBase64 };
}

async function waitForHealth(port) {
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      if (r.ok) return await r.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Test hub on port ${port} failed to start`);
}

function expectWsRejected(url, headers, expectedStatus) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.on("open", () => {
      ws.close();
      reject(new Error(`Expected HTTP ${expectedStatus} rejection, but WS opened`));
    });
    ws.on("unexpected-response", (_req, res) => {
      if (res.statusCode === expectedStatus) resolve();
      else reject(new Error(`Expected HTTP ${expectedStatus}, got ${res.statusCode}`));
    });
    ws.on("error", () => {});
  });
}

function spawnMcpClient({ port, token, cdpPort, flowsDir, tracesDir }) {
  const p = spawn(process.execPath, [path.join(ROOT, "server", "mcp-server.mjs")], {
    env: {
      ...process.env,
      AG_CHROME_PORT: String(port),
      AG_CHROME_TOKEN: token,
      AG_CDP_PORT: String(cdpPort),
      AG_CHROME_FLOWS_DIR: flowsDir,
      AG_CHROME_TRACES_DIR: tracesDir,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  const waiters = new Map();
  p.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id != null && waiters.has(msg.id)) {
        const fn = waiters.get(msg.id);
        waiters.delete(msg.id);
        fn(msg);
      }
    }
  });
  let reqId = 1;
  const client = {
    proc: p,
    call(method, params = {}) {
      const id = reqId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`MCP timeout: ${method}`)), 12000);
        waiters.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    },
    notify(method, params = {}) {
      p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    },
    close() {
      try {
        p.kill();
      } catch {}
    },
  };
  spawnedClients.push(client);
  return client;
}

function parseToolJson(mcpResp) {
  assert.ok(mcpResp?.result, `Missing MCP result: ${JSON.stringify(mcpResp)}`);
  assert.notEqual(
    mcpResp.result.isError,
    true,
    `Tool returned unexpected error: ${mcpResp.result.content?.[0]?.text}`,
  );
  return JSON.parse(mcpResp.result.content[0].text);
}

try {
  console.log("=== 1. Syntax, Manifest v3.0.0, Package & Secret Hygiene Checks ===");
  const jsFiles = [
    "bin/cli.mjs",
    "server/config.mjs",
    "server/flows.mjs",
    "server/cdp-fallback.mjs",
    "server/hub.mjs",
    "server/mcp-server.mjs",
    "scripts/init-config.mjs",
    "scripts/generate-icons.mjs",
    "scripts/setup.mjs",
    "scripts/pack-cws.mjs",
    "scripts/verify.mjs",
    "extension/content-engine.js",
    "extension/background.js",
    "extension/panel.js",
  ];
  for (const rel of jsFiles) {
    const full = path.join(ROOT, rel);
    assert.ok(fs.existsSync(full), `Missing file: ${rel}`);
    const chk = spawnSync(process.execPath, ["--check", full], { encoding: "utf8" });
    assert.equal(chk.status, 0, `Syntax error in ${rel}: ${chk.stderr}`);
    if (rel.startsWith("extension/")) {
      const src = fs.readFileSync(full, "utf8");
      assert.ok(!/\bnew\s+Function\s*\(/.test(src), `MV3 CSP violation: new Function() in ${rel}`);
      assert.ok(!/\beval\s*\(/.test(src), `MV3 CSP violation: eval() in ${rel}`);
    }
  }

  const cliVer = spawnSync(process.execPath, [path.join(ROOT, "bin", "cli.mjs"), "--version"], {
    encoding: "utf8",
  });
  assert.equal(cliVer.status, 0, `CLI --version failed: ${cliVer.stderr}`);
  assert.equal(cliVer.stdout.trim(), "3.0.0");

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.equal(pkg.version, "3.0.0", `Expected package.json version 3.0.0, got ${pkg.version}`);

  const manifestPath = path.join(ROOT, "extension", "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.version, "3.0.0", `Expected manifest version 3.0.0, got ${manifest.version}`);
  assert.ok(
    manifest.description.length <= 132,
    `CWS manifest description exceeds 132 chars (${manifest.description.length})`,
  );
  for (const perm of ["downloads", "debugger", "scripting", "tabs", "tabGroups"]) {
    assert.ok(manifest.permissions.includes(perm), `Manifest missing permission: ${perm}`);
  }
  for (const sz of ["16", "32", "48", "128"]) {
    const iconFile = path.join(ROOT, "extension", manifest.icons[sz]);
    assert.ok(fs.existsSync(iconFile), `Missing icon: ${iconFile}`);
    assert.ok(fs.statSync(iconFile).size > 100, `Icon too small: ${iconFile}`);
  }
  const gitignore = fs.readFileSync(path.join(ROOT, ".gitignore"), "utf8");
  assert.ok(
    gitignore.includes("extension/bridge.config.json"),
    ".gitignore must exclude extension/bridge.config.json",
  );
  console.log("PASS: All 14 JS/MJS files, MV3 manifest v3.0.0, CSP hygiene, CLI, permissions, icons, package.json, and .gitignore verified.");

  console.log("=== 2. Unit Tests: server/flows.mjs ===");
  process.env.AG_CHROME_FLOWS_DIR = tmpFlowsDir;
  process.env.AG_CHROME_TRACES_DIR = tmpTracesDir;

  const savedBatch = saveFlow({
    name: "Login Checkout Flow",
    description: "Parameterized batch flow",
    domain: "shop.example.com",
    kind: "batch",
    steps: [
      { action: "type", selector: "#email", text: "{{user.email}}" },
      { action: "click", text: "{{cta}}" },
    ],
  });
  assert.equal(savedBatch.slug, "login-checkout-flow");
  assert.equal(savedBatch.kind, "batch");

  saveFlow({
    name: "Billing API Fetch",
    description: "Fetch invoices",
    domain: "billing.example.com",
    kind: "fetch",
    request: { url: "https://billing.example.com/api/{{id}}", method: "GET" },
  });

  const allFlows = listFlows();
  assert.equal(allFlows.length, 2);
  const shopFlows = listFlows({ domain: "shop.example" });
  assert.equal(shopFlows.length, 1);
  assert.equal(shopFlows[0].slug, "login-checkout-flow");

  const loaded = getFlow("Login Checkout Flow");
  assert.ok(loaded);
  assert.equal(loaded.steps.length, 2);

  const interpolated = interpolateParams(
    {
      title: "Hello {{user.name}}",
      nested: { url: "https://example.com/{{ id }}", tags: ["{{tag}}", "static"] },
      keepMissing: "{{unprovided}}",
    },
    { user: { name: "Ada" }, id: 42, tag: "vip" },
  );
  assert.equal(interpolated.title, "Hello Ada");
  assert.equal(interpolated.nested.url, "https://example.com/42");
  assert.deepEqual(interpolated.nested.tags, ["vip", "static"]);
  assert.equal(interpolated.keepMissing, "{{unprovided}}");
  assert.throws(() => interpolateParams("{{missing}}", {}, { strict: true }), /Missing required/);

  appendTrace({ clientId: "unit_1", action: "snapshot", ok: true, latencyMs: 12, detail: { tabId: 7 } });
  appendTrace({ clientId: "unit_1", action: "click", ok: false, latencyMs: 5, error: "Stale ref" });
  const unitTraces = readRecentTraces(10);
  assert.equal(unitTraces.length, 2);
  assert.equal(unitTraces[0].action, "snapshot");
  assert.equal(unitTraces[1].ok, false);
  assert.equal(unitTraces[1].error, "Stale ref");

  const delRes = deleteFlow("Billing API Fetch");
  assert.equal(delRes.deleted, true);
  assert.equal(getFlow("Billing API Fetch"), null);
  assert.equal(deleteFlow("Login Checkout Flow").deleted, true);
  console.log("PASS: server/flows.mjs save/list/filter/get/interpolate/traces/delete verified.");

  console.log("=== 3. Unit Tests: server/cdp-fallback.mjs ===");
  const unusedPort = await getFreePort();
  const unavailProbe = await probeDirectCdp(unusedPort, 250);
  assert.equal(unavailProbe.available, false);
  assert.equal(unavailProbe.port, unusedPort);

  const mockCdp = await startMockCdpServer();
  mockCdpHttp = mockCdp.httpServer;
  mockCdpWss = mockCdp.wss;

  const availProbe = await probeDirectCdp(mockCdp.port, 1000);
  assert.equal(availProbe.available, true);
  assert.equal(availProbe.port, mockCdp.port);
  assert.equal(availProbe.targetCount, 2);
  assert.ok(availProbe.browser.includes("Chrome"));

  const byUrl = await findCdpTarget({ url: "billing.example.com", port: mockCdp.port });
  assert.equal(byUrl?.id, "TARGET_PAGE_2");
  const byTitle = await findCdpTarget({ title: "Dashboard", port: mockCdp.port });
  assert.equal(byTitle?.id, "TARGET_PAGE_1");
  const byDefault = await findCdpTarget({ port: mockCdp.port });
  assert.equal(byDefault?.id, "TARGET_PAGE_1");

  const cdpEval = await sendDirectCdpCommand({
    targetId: "TARGET_PAGE_1",
    method: "Runtime.evaluate",
    params: { expression: "1+1" },
    port: mockCdp.port,
  });
  assert.equal(cdpEval.result.value, "eval:1+1");

  const directShot = await captureTabViaDirectCdp({
    url: "https://example.com/dashboard",
    format: "jpeg",
    quality: 85,
    fullPage: true,
    port: mockCdp.port,
  });
  assert.equal(directShot.transport, "direct_cdp");
  assert.equal(directShot.base64, mockCdp.fakePngBase64);
  assert.equal(directShot.mimeType, "image/jpeg");
  assert.equal(directShot.targetId, "TARGET_PAGE_1");
  console.log("PASS: server/cdp-fallback.mjs probe, target lookup, direct command, and screenshot verified.");

  console.log("=== 4. Hub v3.0.0 Security, Health, Client Isolation & Tracing ===");
  const TEST_PORT = await getFreePort();
  const TEST_TOKEN = crypto.randomBytes(32).toString("hex");
  const hubTracesDir = path.join(tmpBase, "hub-traces");
  const e2eFlowsDir = path.join(tmpBase, "e2e-flows");

  hubProc = spawn(process.execPath, [path.join(ROOT, "server", "hub.mjs")], {
    env: {
      ...process.env,
      AG_CHROME_PORT: String(TEST_PORT),
      AG_CHROME_TOKEN: TEST_TOKEN,
      AG_CHROME_TRACES_DIR: hubTracesDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const health = await waitForHealth(TEST_PORT);
  assert.equal(health.ok, true);
  assert.equal(health.version, "3.0.0", `Expected hub version 3.0.0, got ${health.version}`);

  await expectWsRejected(
    `ws://127.0.0.1:${TEST_PORT}/?role=extension&token=${TEST_TOKEN}`,
    { Origin: "https://evil.example" },
    403,
  );
  await expectWsRejected(
    `ws://127.0.0.1:${TEST_PORT}/?role=extension&token=wrong_token`,
    { Origin: "chrome-extension://abcdefghijklmnop" },
    401,
  );

  // Verify 6-digit single-use pairing flow (CWS onboarding)
  const pairStartNoAuth = await fetch(`http://127.0.0.1:${TEST_PORT}/pair/start`, { method: "POST" });
  assert.equal(pairStartNoAuth.status, 401);
  const pairStartEvil = await fetch(`http://127.0.0.1:${TEST_PORT}/pair/start`, {
    method: "POST",
    headers: { Origin: "https://evil.example", Authorization: `Bearer ${TEST_TOKEN}` },
  });
  assert.equal(pairStartEvil.status, 403);
  const pairStartOk = await fetch(`http://127.0.0.1:${TEST_PORT}/pair/start`, {
    method: "POST",
    headers: { Authorization: `Bearer ${TEST_TOKEN}` },
  });
  assert.equal(pairStartOk.status, 200);
  const pairInfo = await pairStartOk.json();
  assert.match(pairInfo.code, /^\d{3}-\d{3}$/);

  const pairEvilExchange = await fetch(`http://127.0.0.1:${TEST_PORT}/pair/exchange`, {
    method: "POST",
    headers: { Origin: "https://evil.example", "Content-Type": "application/json" },
    body: JSON.stringify({ code: pairInfo.code }),
  });
  assert.equal(pairEvilExchange.status, 403);

  const pairWrongCode = await fetch(`http://127.0.0.1:${TEST_PORT}/pair/exchange`, {
    method: "POST",
    headers: { Origin: "chrome-extension://abcdefghijklmnop", "Content-Type": "application/json" },
    body: JSON.stringify({ code: "000-000" === pairInfo.code ? "999-999" : "000-000" }),
  });
  assert.equal(pairWrongCode.status, 401);

  const pairGood = await fetch(`http://127.0.0.1:${TEST_PORT}/pair/exchange`, {
    method: "POST",
    headers: { Origin: "chrome-extension://abcdefghijklmnop", "Content-Type": "application/json" },
    body: JSON.stringify({ code: pairInfo.code }),
  });
  assert.equal(pairGood.status, 200);
  const paired = await pairGood.json();
  assert.equal(paired.ok, true);
  assert.equal(paired.token, TEST_TOKEN);

  // Confirm single-use invalidation
  const pairReplay = await fetch(`http://127.0.0.1:${TEST_PORT}/pair/exchange`, {
    method: "POST",
    headers: { Origin: "chrome-extension://abcdefghijklmnop", "Content-Type": "application/json" },
    body: JSON.stringify({ code: pairInfo.code }),
  });
  assert.equal(pairReplay.status, 401);

  console.log("PASS: Hub v3.0.0 health check, CSWSH Origin rejection (403), token rejection (401), and 6-digit single-use pairing verified.");

  console.log("=== 5. End-to-End: 2 Concurrent MCP Clients + Mock v3 Extension (All 27 Tools) ===");
  const c1 = spawnMcpClient({
    port: TEST_PORT,
    token: TEST_TOKEN,
    cdpPort: mockCdp.port,
    flowsDir: e2eFlowsDir,
    tracesDir: hubTracesDir,
  });
  const c2 = spawnMcpClient({
    port: TEST_PORT,
    token: TEST_TOKEN,
    cdpPort: mockCdp.port,
    flowsDir: e2eFlowsDir,
    tracesDir: hubTracesDir,
  });

  const [init1, init2] = await Promise.all([
    c1.call("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "verify-client-1", version: "3.0" },
    }),
    c2.call("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "verify-client-2", version: "3.0" },
    }),
  ]);
  assert.equal(init1.result.serverInfo.name, "antigravity-chrome");
  assert.equal(init1.result.serverInfo.version, "3.0.0");
  assert.equal(init2.result.serverInfo.version, "3.0.0");
  c1.notify("notifications/initialized");
  c2.notify("notifications/initialized");

  // Verify disconnected browser_status before mock extension connects
  const disconnStatus = parseToolJson(await c1.call("tools/call", { name: "browser_status", arguments: {} }));
  assert.equal(disconnStatus.connected, false);
  assert.equal(disconnStatus.version, "3.0.0");
  assert.equal(disconnStatus.directCdp.available, true);

  // Verify exact 27 tools including all 6 new v3.0 tools
  const listResp = await c1.call("tools/list");
  const toolNames = listResp.result.tools.map((t) => t.name);
  assert.equal(toolNames.length, 27, `Expected exactly 27 tools, got ${toolNames.length}: ${toolNames.join(", ")}`);
  const requiredNewTools = [
    "browser_upload",
    "browser_dialog",
    "browser_downloads",
    "browser_fetch",
    "browser_webmcp",
    "browser_flow",
  ];
  for (const name of requiredNewTools) {
    assert.ok(toolNames.includes(name), `Missing v3 tool: ${name}`);
  }

  // Connect mock v3 extension
  const seenClientIds = new Map(); // action -> Set<clientId>
  const receivedRequests = [];
  const sampleShotBase64 = Buffer.from("mock-extension-bg-shot").toString("base64");

  mockExt = new WebSocket(`ws://127.0.0.1:${TEST_PORT}/?role=extension&token=${TEST_TOKEN}`, {
    headers: { Origin: "chrome-extension://testv3extensionid" },
  });
  await new Promise((res, rej) => {
    mockExt.once("open", res);
    mockExt.once("error", rej);
  });

  mockExt.send(
    JSON.stringify({
      type: "hello",
      version: "3.0.0",
      state: { version: "3.0.0", connected: true, paused: false, scope: "all" },
    }),
  );

  mockExt.on("message", (raw) => {
    const msg = JSON.parse(raw.toString("utf8"));
    if (msg.type !== "request") return;
    receivedRequests.push(msg);
    if (!seenClientIds.has(msg.action)) seenClientIds.set(msg.action, new Set());
    if (msg.clientId) seenClientIds.get(msg.action).add(msg.clientId);

    const p = msg.params || {};
    const handlers = {
      status: () => ({
        version: "3.0.0",
        paused: false,
        scope: "all",
        injectionFirewall: true,
        noFocusSteal: true,
        clientIdEcho: msg.clientId,
      }),
      tabs: () => {
        if (p.action === "search") {
          return {
            query: p.query,
            count: 1,
            matches: [{ id: 42, title: "Example Dashboard", url: "https://example.com/dashboard", score: 12 }],
          };
        }
        if (p.action === "groups") {
          return {
            groups: [{ id: 9, title: "Antigravity", color: "purple", tabCount: 2 }],
          };
        }
        return {
          tabs: [{ id: 42, title: "Example Dashboard", url: "https://example.com/dashboard", active: true }],
        };
      },
      snapshot: () => {
        if (p.mode === "axtree") {
          return {
            tabId: 42,
            mode: "axtree",
            url: "https://example.com/dashboard",
            title: "Example Dashboard",
            nodeCount: 15,
            elementCount: 2,
            elements: '[ax1] button "Submit"\n[ax2] textbox "Query"',
            security: {
              sanitized: true,
              strippedHiddenNodes: 1,
              strippedInvisibleChars: 4,
              injectionWarnings: ["Prompt override attempt ('ignore previous instructions')"],
            },
          };
        }
        return {
          tabId: 42,
          url: "https://example.com/dashboard",
          title: "Example Dashboard",
          frameCount: 2,
          elementCount: 2,
          elements: '[1] link "Docs"\n[f7:1] button "Pay"',
        };
      },
      read_page: () => ({
        tabId: 42,
        mode: p.mode,
        url: "https://example.com/dashboard",
        markdown: "# Dashboard\n\nClean **Markdown** content.",
      }),
      find: () => ({
        tabId: 42,
        count: 1,
        containerEcho: p.container,
        matches: '[10001] button "Export CSV"',
      }),
      click: () => ({
        tabId: 42,
        clicked: true,
        x: p.x,
        y: p.y,
        microDiff: p.microDiff ? { urlChanged: false, addedCount: 1, added: '[2] status "Saved"' } : undefined,
      }),
      hover: () => ({ tabId: 42, hovered: true, ref: p.ref }),
      drag: () => ({
        tabId: 42,
        dragged: true,
        from: { x: p.sourceX ?? 10, y: p.sourceY ?? 10 },
        to: { x: p.targetX ?? 110, y: p.targetY ?? 10 },
      }),
      batch: () => ({
        tabId: 42,
        completed: true,
        smartSettle: p.smartSettle,
        microDiff: p.microDiff,
        stepsEcho: p.steps,
        results: (p.steps || []).map((s, i) => ({ step: i + 1, action: s.action, ok: true })),
      }),
      screenshot: () => ({
        tabId: 42,
        url: "https://example.com/dashboard",
        title: "Example Dashboard",
        mimeType: "image/jpeg",
        base64: sampleShotBase64,
        backgroundCaptured: Boolean(p.background),
      }),
      upload: () => ({
        tabId: 42,
        uploaded: true,
        fileCount: (p.files || []).length,
        files: p.files,
      }),
      dialog: () => ({
        tabId: 42,
        action: p.action,
        armed: p.action === "arm",
        autoAction: p.autoAction || "accept",
      }),
      downloads: () => ({
        count: 1,
        downloads: [{ id: 101, filename: "report.csv", state: "complete" }],
      }),
      fetch: () => ({
        tabId: 42,
        ok: true,
        status: 200,
        url: p.url,
        data: { items: [1, 2, 3], method: p.method },
      }),
      webmcp: () => {
        if (p.action === "call") {
          return { tabId: 42, source: "imperative", name: p.name, result: { ok: true, args: p.args } };
        }
        return {
          tabId: 42,
          count: 1,
          tools: [{ name: "search_orders", description: "Search orders", source: "imperative" }],
        };
      },
      network: () => ({
        tabId: 42,
        count: 1,
        endpoints: [{ method: "GET", origin: "https://example.com", pathname: "/api/orders", count: 3 }],
      }),
      recording: () => ({
        recording: false,
        stepCount: 2,
        steps: [
          { action: "navigate", url: "https://shop.example.com/cart" },
          { action: "click", text: "Checkout", url: "https://shop.example.com/cart" },
        ],
      }),
    };

    const fn = handlers[msg.action];
    if (fn) {
      mockExt.send(JSON.stringify({ type: "response", id: msg.id, ok: true, result: fn() }));
    } else {
      mockExt.send(
        JSON.stringify({ type: "response", id: msg.id, ok: false, error: `Unhandled mock action: ${msg.action}` }),
      );
    }
  });

  // Give hub a moment to register extension hello
  await new Promise((r) => setTimeout(r, 120));

  // Verify distinct clientIds across c1 and c2
  const [st1, st2] = await Promise.all([
    c1.call("tools/call", { name: "browser_status", arguments: {} }),
    c2.call("tools/call", { name: "browser_status", arguments: {} }),
  ]);
  const status1 = parseToolJson(st1);
  const status2 = parseToolJson(st2);
  assert.equal(status1.connected, true);
  assert.equal(status2.connected, true);
  assert.ok(status1.hub.clientId && status2.hub.clientId);
  assert.notEqual(
    status1.hub.clientId,
    status2.hub.clientId,
    `Expected distinct clientIds, got ${status1.hub.clientId} and ${status2.hub.clientId}`,
  );
  assert.equal(status1.extension.clientIdEcho, status1.hub.clientId);
  assert.equal(status2.extension.clientIdEcho, status2.hub.clientId);
  assert.equal(seenClientIds.get("status")?.size, 2);

  // Parallel tool roundtrips across both clients
  const t0 = Date.now();
  const [
    tabsSearchRes,
    tabsGroupsRes,
    snapAxRes,
    readMdRes,
    findContainerRes,
    clickCoordRes,
    hoverRefRes,
    dragRes,
    batchRes,
    bgShotRes,
    directShotRes,
    uploadOkRes,
    uploadMissingRes,
    dialogRes,
    downloadsRes,
    fetchRes,
    webmcpListRes,
    webmcpCallRes,
    netDiscoverRes,
    directCdpRes,
  ] = await Promise.all([
    c1.call("tools/call", { name: "browser_tabs", arguments: { action: "search", query: "Dashboard" } }),
    c2.call("tools/call", { name: "browser_tabs", arguments: { action: "groups" } }),
    c1.call("tools/call", { name: "browser_snapshot", arguments: { mode: "axtree", includeWebMcp: true } }),
    c2.call("tools/call", { name: "browser_read_page", arguments: { mode: "markdown" } }),
    c1.call("tools/call", { name: "browser_find", arguments: { query: "Export", container: "#toolbar" } }),
    c2.call("tools/call", { name: "browser_click", arguments: { x: 120, y: 240, microDiff: true } }),
    c1.call("tools/call", { name: "browser_hover", arguments: { ref: "f7:1" } }),
    c2.call("tools/call", { name: "browser_drag", arguments: { sourceX: 10, sourceY: 20, targetX: 210, targetY: 20 } }),
    c1.call("tools/call", {
      name: "browser_batch",
      arguments: {
        smartSettle: true,
        microDiff: true,
        steps: [
          { action: "hover", ref: 1 },
          { action: "click", ref: "f7:1" },
          { action: "assert_url", urlIncludes: "example.com" },
        ],
      },
    }),
    c2.call("tools/call", { name: "browser_screenshot", arguments: { tabId: 42, background: true } }),
    c1.call("tools/call", {
      name: "browser_screenshot",
      arguments: { tabId: 42, useDirectCdp: true, savePath: tmpShotFile },
    }),
    c2.call("tools/call", { name: "browser_upload", arguments: { ref: 5, files: [tmpUploadFile] } }),
    c1.call("tools/call", {
      name: "browser_upload",
      arguments: { selector: 'input[type="file"]', files: [path.join(tmpBase, "does-not-exist.pdf")] },
    }),
    c2.call("tools/call", { name: "browser_dialog", arguments: { action: "arm", autoAction: "accept", bannerFree: true } }),
    c1.call("tools/call", { name: "browser_downloads", arguments: { action: "list", limit: 10 } }),
    c2.call("tools/call", { name: "browser_fetch", arguments: { url: "https://example.com/api/orders", method: "GET" } }),
    c1.call("tools/call", { name: "browser_webmcp", arguments: { action: "list" } }),
    c2.call("tools/call", { name: "browser_webmcp", arguments: { action: "call", name: "search_orders", args: { limit: 5 } } }),
    c1.call("tools/call", { name: "browser_network", arguments: { action: "discover" } }),
    c2.call("tools/call", {
      name: "browser_cdp",
      arguments: {
        action: "send",
        useDirectCdp: true,
        targetUrl: "example.com/dashboard",
        method: "Runtime.evaluate",
        params: { expression: "document.title" },
      },
    }),
  ]);
  const parallelMs = Date.now() - t0;

  assert.equal(parseToolJson(tabsSearchRes).count, 1);
  assert.equal(parseToolJson(tabsGroupsRes).groups[0].title, "Antigravity");

  const snapAx = parseToolJson(snapAxRes);
  assert.equal(snapAx.mode, "axtree");
  assert.ok(
    typeof snapAx._securityWarning === "string" && snapAx._securityWarning.includes("prompt-injection firewall"),
    "Expected _securityWarning spotlighting on injection warnings",
  );

  assert.ok(parseToolJson(readMdRes).markdown.includes("Clean **Markdown**"));
  assert.equal(parseToolJson(findContainerRes).containerEcho, "#toolbar");

  const clickData = parseToolJson(clickCoordRes);
  assert.equal(clickData.clicked, true);
  assert.equal(clickData.x, 120);
  assert.equal(clickData.y, 240);
  assert.equal(clickData.microDiff.addedCount, 1);

  assert.equal(parseToolJson(hoverRefRes).hovered, true);
  assert.equal(parseToolJson(dragRes).to.x, 210);

  const batchData = parseToolJson(batchRes);
  assert.equal(batchData.completed, true);
  assert.equal(batchData.smartSettle, true);
  assert.equal(batchData.microDiff, true);

  assert.equal(bgShotRes.result.content[0].type, "image");
  assert.equal(bgShotRes.result.content[0].data, sampleShotBase64);
  assert.equal(JSON.parse(bgShotRes.result.content[1].text).backgroundCaptured, true);

  assert.equal(directShotRes.result.content[0].type, "image");
  assert.equal(JSON.parse(directShotRes.result.content[1].text).transport, "direct_cdp");
  assert.ok(fs.existsSync(tmpShotFile), "Expected Direct-CDP screenshot to be saved to disk");

  const uploadOk = parseToolJson(uploadOkRes);
  assert.equal(uploadOk.uploaded, true);
  assert.equal(uploadOk.files[0], path.resolve(tmpUploadFile));
  assert.equal(uploadMissingRes.result.isError, true, "Expected non-existent upload file to be rejected");
  assert.ok(uploadMissingRes.result.content[0].text.includes("does not exist"));

  assert.equal(parseToolJson(dialogRes).armed, true);
  assert.equal(parseToolJson(downloadsRes).downloads[0].filename, "report.csv");
  assert.equal(parseToolJson(fetchRes).status, 200);
  assert.equal(parseToolJson(webmcpListRes).tools[0].name, "search_orders");
  assert.equal(parseToolJson(webmcpCallRes).result.args.limit, 5);
  assert.equal(parseToolJson(netDiscoverRes).endpoints[0].pathname, "/api/orders");
  assert.equal(parseToolJson(directCdpRes).transport, "direct_cdp");

  // Full browser_flow E2E lifecycle
  const flowSaved = parseToolJson(
    await c1.call("tools/call", {
      name: "browser_flow",
      arguments: {
        action: "save",
        name: "e2e-search-flow",
        description: "Search and click",
        domain: "example.com",
        kind: "batch",
        steps: [
          { action: "type", selector: "#q", text: "{{query}}" },
          { action: "click", text: "{{btn}}" },
        ],
      },
    }),
  );
  assert.equal(flowSaved.saved, true);

  const flowList = parseToolJson(
    await c2.call("tools/call", { name: "browser_flow", arguments: { action: "list", domain: "example.com" } }),
  );
  assert.equal(flowList.count, 1);

  const flowGet = parseToolJson(
    await c1.call("tools/call", { name: "browser_flow", arguments: { action: "get", name: "e2e-search-flow" } }),
  );
  assert.equal(flowGet.slug, "e2e-search-flow");

  const flowRun = parseToolJson(
    await c2.call("tools/call", {
      name: "browser_flow",
      arguments: {
        action: "run",
        name: "e2e-search-flow",
        params: { query: "antigravity v3", btn: "Go" },
      },
    }),
  );
  assert.equal(flowRun.completed, true);
  assert.equal(flowRun.stepsEcho[0].text, "antigravity v3");
  assert.equal(flowRun.stepsEcho[1].text, "Go");

  const flowFromRec = parseToolJson(
    await c1.call("tools/call", {
      name: "browser_flow",
      arguments: { action: "from_recording", name: "recorded-cart-flow" },
    }),
  );
  assert.equal(flowFromRec.saved, true);
  assert.equal(flowFromRec.recordedStepCount, 2);
  assert.equal(flowFromRec.flow.domain, "shop.example.com");

  const flowTraces = parseToolJson(
    await c2.call("tools/call", { name: "browser_flow", arguments: { action: "traces", limit: 100 } }),
  );
  assert.ok(flowTraces.count >= 10, `Expected hub JSONL traces to be written, got ${flowTraces.count}`);

  const flowDel1 = parseToolJson(
    await c1.call("tools/call", { name: "browser_flow", arguments: { action: "delete", name: "e2e-search-flow" } }),
  );
  const flowDel2 = parseToolJson(
    await c1.call("tools/call", { name: "browser_flow", arguments: { action: "delete", name: "recorded-cart-flow" } }),
  );
  assert.equal(flowDel1.deleted, true);
  assert.equal(flowDel2.deleted, true);

  console.log(
    `PASS: 2 concurrent MCP clients verified (27 tools, distinct clientIds, 20 parallel calls in ${parallelMs}ms, full flow lifecycle, ${flowTraces.count} hub traces).`,
  );
} finally {
  if (prevFlowsEnv === undefined) delete process.env.AG_CHROME_FLOWS_DIR;
  else process.env.AG_CHROME_FLOWS_DIR = prevFlowsEnv;
  if (prevTracesEnv === undefined) delete process.env.AG_CHROME_TRACES_DIR;
  else process.env.AG_CHROME_TRACES_DIR = prevTracesEnv;

  for (const c of spawnedClients) c.close();
  try {
    mockExt?.close();
  } catch {}
  try {
    hubProc?.kill();
  } catch {}
  try {
    mockCdpWss?.close();
  } catch {}
  try {
    mockCdpHttp?.close();
  } catch {}
  try {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  } catch {}
}

console.log("=== ALL v3.0.0 CHECKS PASSED ===");
