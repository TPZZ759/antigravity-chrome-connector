import crypto from "node:crypto";
import http from "node:http";
import { WebSocketServer } from "ws";
import { ensureConfig, isAllowedOrigin, verifyToken } from "./config.mjs";
import { appendTrace } from "./flows.mjs";

const HUB_VERSION = "3.0.0";

const cfg = ensureConfig();
const PORT = Number(process.env.AG_CHROME_PORT || cfg.port);
const HOST = cfg.host; // Strictly 127.0.0.1
const TOKEN = process.env.AG_CHROME_TOKEN || cfg.token;

let extensionSocket = null;
let extensionMeta = {
  connected: false,
  connectedAt: null,
  lastHeartbeatAt: null,
  extensionId: null,
  extensionVersion: null,
  state: null,
};

const mcpClients = new Set();
const clientMeta = new Map(); // ws -> { clientId, connectedAt, leasedTabs: Set<number> }
let nextClientId = 1;
let nextHubReqId = 1;
const pendingRequests = new Map(); // hubReqId -> { client, clientId, originalId, timer, action, params, startedAt }
const recentEvents = [];

function recordEvent(entry) {
  recentEvents.push({ ts: Date.now(), ...entry });
  if (recentEvents.length > 50) recentEvents.shift();
}

function safeSend(ws, obj) {
  if (ws && ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(obj));
    return true;
  }
  return false;
}

function getClientLeasesSummary() {
  return Array.from(clientMeta.values()).map((meta) => ({
    clientId: meta.clientId,
    connectedAt: meta.connectedAt,
    leasedTabs: Array.from(meta.leasedTabs),
  }));
}

function trackTabLeaseFromRequest(meta, action, params) {
  if (!meta || !params || typeof params !== "object") return;
  if (Number.isInteger(params.tabId)) {
    if (action === "tabs" && params.action === "close") {
      meta.leasedTabs.delete(params.tabId);
      for (const other of clientMeta.values()) {
        other.leasedTabs.delete(params.tabId);
      }
    } else {
      meta.leasedTabs.add(params.tabId);
    }
  }
}

function trackTabLeaseFromResponse(meta, action, params, result) {
  if (!meta || !result || typeof result !== "object") return;
  if (action === "tabs" && params?.action === "close") {
    const closedId = Number.isInteger(result.closedTabId)
      ? result.closedTabId
      : Number.isInteger(result.tabId)
        ? result.tabId
        : Number.isInteger(params?.tabId)
          ? params.tabId
          : null;
    if (closedId != null) {
      for (const other of clientMeta.values()) {
        other.leasedTabs.delete(closedId);
      }
    }
    return;
  }
  if (Number.isInteger(result.tabId)) {
    meta.leasedTabs.add(result.tabId);
  }
  if (Number.isInteger(result.tab?.id)) {
    meta.leasedTabs.add(result.tab.id);
  }
  if (action === "tabs" && params?.action === "open" && Number.isInteger(result.id)) {
    meta.leasedTabs.add(result.id);
  }
}

function failAllPending(reason) {
  for (const [hubId, req] of pendingRequests.entries()) {
    clearTimeout(req.timer);
    appendTrace({
      clientId: req.clientId,
      action: req.action,
      ok: false,
      latencyMs: Date.now() - req.startedAt,
      error: reason,
    });
    safeSend(req.client, {
      type: "response",
      id: req.originalId,
      ok: false,
      error: reason,
    });
    pendingRequests.delete(hubId);
  }
}

function broadcastHubStatus() {
  const payload = {
    type: "hub_status",
    version: HUB_VERSION,
    extensionConnected: Boolean(extensionSocket && extensionSocket.readyState === extensionSocket.OPEN),
    extensionMeta,
    clientCount: mcpClients.size,
  };
  for (const c of mcpClients) {
    safeSend(c, payload);
  }
}

let activePairing = null; // { code: "123456", display: "123-456", expiresAt: number, attempts: number }

function readJsonBody(req, maxBytes = 8192) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk.toString("utf8");
      if (raw.length > maxBytes) {
        reject(new Error("Payload too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, statusCode, body, originHeader) {
  const headers = { "Content-Type": "application/json" };
  if (originHeader && originHeader.startsWith("chrome-extension://")) {
    headers["Access-Control-Allow-Origin"] = originHeader;
    headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization";
    headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
  }
  res.writeHead(statusCode, headers);
  res.end(JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${HOST}:${PORT}`);
  const origin = req.headers.origin;

  if (req.method === "OPTIONS") {
    if (!isAllowedOrigin(origin)) {
      res.writeHead(403);
      res.end();
      return;
    }
    sendJson(res, 204, {}, origin);
    return;
  }

  if (req.method === "GET" && url.pathname === "/health") {
    const extConnected = Boolean(
      extensionSocket && extensionSocket.readyState === extensionSocket.OPEN,
    );
    sendJson(
      res,
      200,
      {
        ok: true,
        version: HUB_VERSION,
        pid: process.pid,
        port: PORT,
        extensionConnected: extConnected,
        clientCount: mcpClients.size,
        uptimeSec: Math.round(process.uptime()),
      },
      origin,
    );
    return;
  }

  if (req.method === "POST" && url.pathname === "/pair/start") {
    // Only local CLI (no Origin header) with valid Bearer token may mint a pairing code
    const authHeader = req.headers.authorization || "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (origin || !verifyToken(bearer, TOKEN)) {
      sendJson(res, origin ? 403 : 401, { ok: false, error: "Unauthorized pairing start" });
      return;
    }
    const digits = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
    const display = `${digits.slice(0, 3)}-${digits.slice(3)}`;
    activePairing = {
      code: digits,
      display,
      expiresAt: Date.now() + 5 * 60 * 1000,
      attempts: 0,
    };
    recordEvent({ kind: "pairing_started" });
    sendJson(res, 200, {
      ok: true,
      code: display,
      wsUrl: `ws://${HOST}:${PORT}`,
      expiresInSec: 300,
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/pair/exchange") {
    if (!isAllowedOrigin(origin)) {
      sendJson(res, 403, { ok: false, error: "Forbidden origin" });
      return;
    }
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message }, origin);
      return;
    }
    if (!activePairing || Date.now() > activePairing.expiresAt) {
      activePairing = null;
      sendJson(
        res,
        401,
        { ok: false, error: "No active pairing code. Run 'npx antigravity-chrome-connector pair' first." },
        origin,
      );
      return;
    }
    const provided = String(body?.code || "").replace(/[^0-9]/g, "");
    if (!verifyToken(provided, activePairing.code)) {
      activePairing.attempts += 1;
      if (activePairing.attempts >= 5) {
        activePairing = null;
        sendJson(res, 401, { ok: false, error: "Too many failed attempts. Generate a new code." }, origin);
        return;
      }
      sendJson(res, 401, { ok: false, error: "Invalid pairing code." }, origin);
      return;
    }
    activePairing = null;
    recordEvent({ kind: "pairing_completed", origin: origin || "local" });
    sendJson(
      res,
      200,
      {
        ok: true,
        wsUrl: `ws://${HOST}:${PORT}`,
        token: TOKEN,
      },
      origin,
    );
    return;
  }

  sendJson(res, 404, { ok: false, error: "Not found" }, origin);
});

const wss = new WebSocketServer({
  noServer: true,
  maxPayload: 32 * 1024 * 1024, // 32 MiB for high-res fullPage screenshots / network bodies
});

server.on("upgrade", (req, socket, head) => {
  const origin = req.headers.origin;
  if (!isAllowedOrigin(origin)) {
    socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }

  const url = new URL(req.url || "/", `http://${HOST}:${PORT}`);
  const authHeader = req.headers.authorization || "";
  const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const queryToken = url.searchParams.get("token") || "";
  const providedToken = bearer || queryToken;

  if (!verifyToken(providedToken, TOKEN)) {
    socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }

  const role = url.searchParams.get("role") || "client";
  if (role !== "extension" && role !== "client") {
    socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit("connection", ws, req, role, origin || null);
  });
});

wss.on("connection", (ws, _req, role, origin) => {
  if (role === "extension") {
    if (extensionSocket && extensionSocket !== ws) {
      try {
        extensionSocket.close(4000, "Replaced by newer extension connection");
      } catch {}
    }
    extensionSocket = ws;
    extensionMeta = {
      connected: true,
      connectedAt: Date.now(),
      lastHeartbeatAt: Date.now(),
      extensionId: origin ? origin.replace("chrome-extension://", "") : null,
      extensionVersion: null,
      state: null,
    };
    recordEvent({ kind: "extension_connected", extensionId: extensionMeta.extensionId });
    safeSend(ws, {
      type: "welcome",
      version: HUB_VERSION,
      hubPid: process.pid,
      clientCount: mcpClients.size,
    });
    broadcastHubStatus();

    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString("utf8"));
      } catch {
        return;
      }

      if (msg.type === "ping") {
        extensionMeta.lastHeartbeatAt = Date.now();
        safeSend(ws, { type: "pong", ts: Date.now(), clientCount: mcpClients.size });
        return;
      }

      if (msg.type === "hello") {
        extensionMeta.extensionVersion = msg.version || null;
        extensionMeta.state = msg.state || null;
        extensionMeta.lastHeartbeatAt = Date.now();
        broadcastHubStatus();
        return;
      }

      if (msg.type === "state_update") {
        extensionMeta.state = msg.state || null;
        broadcastHubStatus();
        return;
      }

      if (msg.type === "response" && msg.id != null) {
        const reqEntry = pendingRequests.get(msg.id);
        if (!reqEntry) return;
        clearTimeout(reqEntry.timer);
        pendingRequests.delete(msg.id);
        const latencyMs = Date.now() - reqEntry.startedAt;
        const ok = Boolean(msg.ok);

        const cMeta = clientMeta.get(reqEntry.client);
        if (ok && cMeta) {
          trackTabLeaseFromResponse(cMeta, reqEntry.action, reqEntry.params, msg.result);
        }

        appendTrace({
          clientId: reqEntry.clientId,
          action: reqEntry.action,
          ok,
          latencyMs,
          detail: Number.isInteger(reqEntry.params?.tabId)
            ? { tabId: reqEntry.params.tabId }
            : undefined,
          error: ok ? undefined : msg.error || "Unknown browser extension error",
        });

        safeSend(reqEntry.client, {
          type: "response",
          id: reqEntry.originalId,
          ok,
          result: msg.result,
          error: msg.error,
          latencyMs,
        });
      }
    });

    ws.on("close", () => {
      if (extensionSocket === ws) {
        extensionSocket = null;
        extensionMeta.connected = false;
        recordEvent({ kind: "extension_disconnected" });
        failAllPending("Chrome extension disconnected while executing command");
        broadcastHubStatus();
      }
    });

    ws.on("error", () => {
      // handled by close
    });
    return;
  }

  // role === "client" (Antigravity MCP stdio server instance)
  const clientId = `cli_${nextClientId++}`;
  const meta = {
    clientId,
    connectedAt: Date.now(),
    leasedTabs: new Set(),
  };
  mcpClients.add(ws);
  clientMeta.set(ws, meta);
  recordEvent({ kind: "client_connected", clientId });

  safeSend(ws, {
    type: "hub_status",
    version: HUB_VERSION,
    clientId,
    extensionConnected: Boolean(
      extensionSocket && extensionSocket.readyState === extensionSocket.OPEN,
    ),
    extensionMeta,
    clientCount: mcpClients.size,
  });
  if (extensionSocket) {
    safeSend(extensionSocket, { type: "client_count", count: mcpClients.size });
  }

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString("utf8"));
    } catch {
      return;
    }

    if (msg.type === "ping") {
      safeSend(ws, { type: "pong", ts: Date.now() });
      return;
    }

    if (msg.type === "hub_info") {
      safeSend(ws, {
        type: "response",
        id: msg.id,
        ok: true,
        result: {
          version: HUB_VERSION,
          hubPid: process.pid,
          host: HOST,
          port: PORT,
          clientId: meta.clientId,
          extensionConnected: Boolean(
            extensionSocket && extensionSocket.readyState === extensionSocket.OPEN,
          ),
          extensionMeta,
          clientCount: mcpClients.size,
          clients: getClientLeasesSummary(),
          recentEvents: recentEvents.slice(-15),
        },
      });
      return;
    }

    if (msg.type === "request") {
      if (!extensionSocket || extensionSocket.readyState !== extensionSocket.OPEN) {
        safeSend(ws, {
          type: "response",
          id: msg.id,
          ok: false,
          error:
            "Antigravity Chrome extension is not connected. Run 'npm run setup', load the unpacked extension/ folder in chrome://extensions, and verify the badge shows ON.",
        });
        return;
      }

      const params = msg.params || {};
      trackTabLeaseFromRequest(meta, msg.action, params);

      const hubId = `h_${nextHubReqId++}`;
      const startedAt = Date.now();
      const timeoutMs = Math.min(Math.max(Number(msg.timeoutMs) || 35000, 1000), 180000);
      const timer = setTimeout(() => {
        pendingRequests.delete(hubId);
        const errMsg = `Timed out after ${timeoutMs}ms waiting for Chrome extension on action '${msg.action}'`;
        appendTrace({
          clientId: meta.clientId,
          action: msg.action,
          ok: false,
          latencyMs: Date.now() - startedAt,
          error: errMsg,
        });
        safeSend(ws, {
          type: "response",
          id: msg.id,
          ok: false,
          error: errMsg,
        });
      }, timeoutMs);

      pendingRequests.set(hubId, {
        client: ws,
        clientId: meta.clientId,
        originalId: msg.id,
        timer,
        action: msg.action,
        params,
        startedAt,
      });

      safeSend(extensionSocket, {
        type: "request",
        id: hubId,
        clientId: meta.clientId,
        action: msg.action,
        params,
      });
    }
  });

  ws.on("close", () => {
    mcpClients.delete(ws);
    clientMeta.delete(ws);
    recordEvent({ kind: "client_disconnected", clientId: meta.clientId });
    for (const [hubId, req] of pendingRequests.entries()) {
      if (req.client === ws) {
        clearTimeout(req.timer);
        pendingRequests.delete(hubId);
      }
    }
    if (extensionSocket) {
      safeSend(extensionSocket, { type: "client_count", count: mcpClients.size });
    }
  });
});

server.on("error", (err) => {
  if (err && err.code === "EADDRINUSE") {
    // Another hub is already running on this port — exit cleanly.
    process.exit(0);
  }
  console.error("[antigravity-chrome-hub] error:", err);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.error(
    `[antigravity-chrome-hub] v${HUB_VERSION} listening on ws://${HOST}:${PORT} (pid=${process.pid})`,
  );
});

function shutdown() {
  failAllPending("Hub shutting down");
  try {
    wss.close();
    server.close();
  } catch {}
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
