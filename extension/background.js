const EXTENSION_VERSION = "3.0.0";
const KEEPALIVE_ALARM = "ag-ws-watchdog";
const ANTIGRAVITY_GROUP_TITLE = "Antigravity";
const ANTIGRAVITY_GROUP_COLOR = "purple";

const DEFAULT_SETTINGS = {
  wsUrl: "ws://127.0.0.1:18792",
  token: "",
  paused: false,
  scope: "all", // "all" | "group" | "active"
  allowEval: true,
  highlight: true,
  blockedDomains: [],
  injectionFirewall: true,
  confirmHighRisk: false,
  noFocusSteal: true,
  autoMicroDiff: false,
};

let settings = { ...DEFAULT_SETTINGS };
let ws = null;
let reconnectTimer = null;
let heartbeatTimer = null;
let reconnectAttempt = 0;
let connected = false;
let lastPingLatencyMs = null;
let lastPingSentAt = null;
let hubClientCount = 0;
let antigravityGroupId = null;

// v3.0 in-memory state
let injectionAlertsCount = 0;
const pendingConfirmations = new Map(); // id -> { id, action, summary, url, riskReason, createdAt, resolve }
let recordingActive = false;
const recordedSteps = [];
const cachedTabText = new Map(); // tabId -> { title, url, snippet, ts }
const dialogStates = new Map(); // tabId -> { autoAction: "none"|"accept"|"dismiss", lastDialog: null, activeDialog: null }

const actionLog = [];
const attachedTabs = new Set();
const consoleBuffers = new Map();
const networkBuffers = new Map();
const lastSnapshots = new Map(); // `${clientId}:${tabId}` -> { url, title, lines: string[] }

function snapshotKey(clientId, tabId) {
  return `${clientId || "default"}:${tabId}`;
}

function getDialogState(tabId) {
  if (!dialogStates.has(tabId)) {
    dialogStates.set(tabId, {
      autoAction: "none",
      lastDialog: null,
      activeDialog: null,
    });
  }
  return dialogStates.get(tabId);
}

function parseRefTarget(ref, explicitFrameId) {
  if (typeof ref === "string") {
    const m = /^f(\d+):(\d+)$/.exec(ref.trim());
    if (m) {
      return { frameId: Number(m[1]), localRef: Number(m[2]) };
    }
    const n = Number(ref);
    if (Number.isFinite(n)) {
      return { frameId: explicitFrameId ?? 0, localRef: n };
    }
  }
  if (typeof ref === "number") {
    return { frameId: explicitFrameId ?? 0, localRef: ref };
  }
  return { frameId: explicitFrameId ?? 0, localRef: undefined };
}

function pushLog(entry) {
  actionLog.unshift({ ts: Date.now(), ...entry });
  if (actionLog.length > 60) actionLog.length = 60;
  broadcastPanelUpdate();
}

function recordActionStep(action, params = {}, url = "") {
  if (!recordingActive) return;
  const step = { action, ts: Date.now() };
  if (url) step.url = url;

  const allowedKeys = [
    "url",
    "direction",
    "ref",
    "selector",
    "text",
    "x",
    "y",
    "value",
    "label",
    "index",
    "key",
    "clear",
    "submit",
    "rightClick",
    "doubleClick",
    "trusted",
    "sourceRef",
    "targetRef",
    "sourceSelector",
    "targetSelector",
    "sourceX",
    "sourceY",
    "targetX",
    "targetY",
    "deltaX",
    "deltaY",
    "amount",
    "files",
    "frameId",
    "waitAfterMs",
  ];
  for (const k of allowedKeys) {
    if (params[k] !== undefined) {
      step[k] = params[k];
    }
  }
  recordedSteps.push(step);
  if (recordedSteps.length > 500) recordedSteps.shift();
  broadcastPanelUpdate();
}

function serializePendingConfirmations() {
  return Array.from(pendingConfirmations.values()).map(({ resolve, ...rest }) => rest);
}

function getPublicState() {
  return {
    version: EXTENSION_VERSION,
    connected,
    paused: settings.paused,
    scope: settings.scope,
    allowEval: settings.allowEval,
    highlight: settings.highlight,
    blockedDomains: settings.blockedDomains,
    injectionFirewall: settings.injectionFirewall,
    confirmHighRisk: settings.confirmHighRisk,
    noFocusSteal: settings.noFocusSteal,
    autoMicroDiff: settings.autoMicroDiff,
    wsUrl: settings.wsUrl,
    tokenSet: Boolean(settings.token),
    lastPingLatencyMs,
    hubClientCount,
    attachedDebuggerTabs: Array.from(attachedTabs),
    antigravityGroupId,
    injectionAlertsCount,
    pendingConfirmations: serializePendingConfirmations(),
    recording: recordingActive,
    recordedStepCount: recordedSteps.length,
    actionLog: actionLog.slice(0, 40),
  };
}

function broadcastPanelUpdate() {
  chrome.runtime.sendMessage({ type: "ag_state", state: getPublicState() }).catch(() => {});
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify({ type: "state_update", state: getPublicState() }));
    } catch {}
  }
}

async function updateBadge() {
  try {
    if (pendingConfirmations.size > 0) {
      await chrome.action.setBadgeText({ text: "ASK" });
      await chrome.action.setBadgeBackgroundColor({ color: "#f59e0b" });
    } else if (!connected) {
      await chrome.action.setBadgeText({ text: "OFF" });
      await chrome.action.setBadgeBackgroundColor({ color: "#dc2626" });
    } else if (settings.paused) {
      await chrome.action.setBadgeText({ text: "II" });
      await chrome.action.setBadgeBackgroundColor({ color: "#d97706" });
    } else if (attachedTabs.size > 0) {
      await chrome.action.setBadgeText({ text: "CDP" });
      await chrome.action.setBadgeBackgroundColor({ color: "#7c3aed" });
    } else {
      await chrome.action.setBadgeText({ text: "ON" });
      await chrome.action.setBadgeBackgroundColor({ color: "#10b981" });
    }
  } catch {}
}

async function readBundledBridgeConfig() {
  try {
    const resp = await fetch(chrome.runtime.getURL("bridge.config.json"));
    if (!resp.ok) return null;
    const data = await resp.json();
    if (data && typeof data.token === "string" && data.token.length >= 32) {
      return data;
    }
  } catch {}
  return null;
}

async function loadSettings() {
  const stored = await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS));
  const localCfg = await readBundledBridgeConfig();

  settings = {
    ...DEFAULT_SETTINGS,
    ...(localCfg ? { wsUrl: localCfg.wsUrl || DEFAULT_SETTINGS.wsUrl, token: localCfg.token } : {}),
    ...stored,
  };

  if (!settings.token && localCfg?.token) {
    settings.token = localCfg.token;
    settings.wsUrl = localCfg.wsUrl || settings.wsUrl;
    await chrome.storage.local.set({ token: settings.token, wsUrl: settings.wsUrl });
  }
  await updateBadge();
}

async function saveSettings(patch) {
  settings = { ...settings, ...patch };
  await chrome.storage.local.set(patch);
  await updateBadge();
  broadcastPanelUpdate();
}

// ---------------- WebSocket Connection & MV3 Keepalive ----------------

function clearTimers() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = Math.min(1000 * Math.pow(1.6, reconnectAttempt), 8000);
  reconnectAttempt = Math.min(reconnectAttempt + 1, 8);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectWs();
  }, delay);
}

function connectWs(force = false) {
  if (force && ws) {
    try {
      ws.close();
    } catch {}
    ws = null;
  }
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  if (!settings.wsUrl || !settings.token) {
    connected = false;
    updateBadge();
    return;
  }

  clearTimers();
  const sep = settings.wsUrl.includes("?") ? "&" : "?";
  const fullUrl = `${settings.wsUrl}${sep}role=extension&token=${encodeURIComponent(settings.token)}`;

  try {
    const socket = new WebSocket(fullUrl);
    ws = socket;

    socket.onopen = () => {
      if (ws !== socket) return;
      connected = true;
      reconnectAttempt = 0;
      updateBadge();
      socket.send(
        JSON.stringify({
          type: "hello",
          version: EXTENSION_VERSION,
          state: getPublicState(),
        }),
      );
      broadcastPanelUpdate();

      heartbeatTimer = setInterval(() => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          lastPingSentAt = Date.now();
          ws.send(JSON.stringify({ type: "ping" }));
        }
      }, 15000);
    };

    socket.onmessage = async (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }

      if (msg.type === "pong") {
        if (lastPingSentAt) lastPingLatencyMs = Date.now() - lastPingSentAt;
        if (typeof msg.clientCount === "number") hubClientCount = msg.clientCount;
        broadcastPanelUpdate();
        return;
      }

      if (msg.type === "welcome" || msg.type === "client_count") {
        if (typeof msg.clientCount === "number") hubClientCount = msg.clientCount;
        if (typeof msg.count === "number") hubClientCount = msg.count;
        broadcastPanelUpdate();
        return;
      }

      if (msg.type === "request" && msg.id != null) {
        const started = Date.now();
        const clientId = msg.clientId || msg.params?._clientId || "default";
        const cleanParams = { ...(msg.params || {}) };
        delete cleanParams._clientId;

        try {
          const result = await handleAction(msg.action, cleanParams, { clientId });
          const latencyMs = Date.now() - started;
          if (msg.action !== "status") {
            pushLog({
              action: msg.action,
              detail: summarizeAction(msg.action, cleanParams),
              ok: true,
              latencyMs,
            });
          }
          socket.send(JSON.stringify({ type: "response", id: msg.id, ok: true, result }));
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          pushLog({
            action: msg.action,
            detail: summarizeAction(msg.action, cleanParams),
            ok: false,
            latencyMs: Date.now() - started,
            error: errMsg,
          });
          socket.send(JSON.stringify({ type: "response", id: msg.id, ok: false, error: errMsg }));
        }
      }
    };

    socket.onclose = () => {
      if (ws === socket) {
        ws = null;
        connected = false;
        clearTimers();
        updateBadge();
        broadcastPanelUpdate();
        scheduleReconnect();
      }
    };

    socket.onerror = () => {};
  } catch {
    connected = false;
    updateBadge();
    scheduleReconnect();
  }
}

function summarizeAction(action, params) {
  if (action === "navigate") return params.url || params.direction || "";
  if (action === "click" || action === "hover") {
    if (params.ref != null) return `[${params.ref}]`;
    if (params.text || params.selector) return params.text || params.selector;
    if (typeof params.x === "number" && typeof params.y === "number") return `(${params.x},${params.y})`;
    return "";
  }
  if (action === "type") {
    return `${params.ref != null ? `[${params.ref}]` : params.selector || ""} (${(params.text || "").length} chars)`;
  }
  if (action === "find") return params.query || params.role || params.selector || "";
  if (action === "batch") return `${(params.steps || []).length} steps`;
  if (action === "tabs") {
    return `${params.action || "list"}${params.url ? " " + params.url : params.query ? " " + params.query : ""}`;
  }
  if (action === "screenshot") return params.annotate ? "annotated SoM" : params.fullPage ? "fullPage" : "viewport";
  if (action === "cdp") return `${params.action} ${params.method || ""}`.trim();
  if (action === "upload") return `${(params.files || []).length} file(s)`;
  if (action === "dialog") return `${params.action || "status"}${params.autoAction ? " " + params.autoAction : ""}`;
  if (action === "downloads") return `${params.action || "list"}${params.query ? " " + params.query : ""}`;
  if (action === "fetch") return `${(params.method || "GET").toUpperCase()} ${params.url || ""}`.trim();
  if (action === "webmcp") return `${params.action || "list"}${params.name ? " " + params.name : ""}`;
  if (action === "recording") return params.action || "get";
  return params.selector || params.mode || params.action || "";
}

// ---------------- Tab Group & Guardrail Helpers ----------------

async function findAntigravityGroupId() {
  try {
    const groups = await chrome.tabGroups.query({ title: ANTIGRAVITY_GROUP_TITLE });
    if (groups.length > 0) {
      antigravityGroupId = groups[0].id;
      return antigravityGroupId;
    }
  } catch {}
  antigravityGroupId = null;
  return null;
}

async function addTabToAntigravityGroup(tabId) {
  try {
    let groupId = await findAntigravityGroupId();
    if (groupId != null) {
      await chrome.tabs.group({ groupId, tabIds: [tabId] });
    } else {
      groupId = await chrome.tabs.group({ tabIds: [tabId] });
      await chrome.tabGroups.update(groupId, {
        title: ANTIGRAVITY_GROUP_TITLE,
        color: ANTIGRAVITY_GROUP_COLOR,
      });
      antigravityGroupId = groupId;
    }
    return groupId;
  } catch {
    return null;
  }
}

function isRestrictedUrl(url) {
  if (!url) return true;
  return (
    url.startsWith("chrome://") ||
    url.startsWith("chrome-extension://") ||
    url.startsWith("edge://") ||
    url.startsWith("about:") ||
    url.startsWith("https://chromewebstore.google.com") ||
    url.startsWith("https://chrome.google.com/webstore")
  );
}

function isBlockedDomain(url) {
  if (!url || !settings.blockedDomains?.length) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return settings.blockedDomains.some((raw) => {
      const d = String(raw || "").trim().toLowerCase();
      if (!d) return false;
      return host === d || host.endsWith("." + d);
    });
  } catch {
    return false;
  }
}

async function resolveTargetTab(tabId, { allowRestricted = false } = {}) {
  if (settings.paused) {
    throw new Error("Automation is PAUSED in the Antigravity Chrome extension panel. Click Resume to continue.");
  }

  let tab = null;
  if (tabId != null) {
    tab = await chrome.tabs.get(tabId);
  } else {
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    tab = active || (await chrome.tabs.query({ active: true }))[0];
  }
  if (!tab) throw new Error("No active Chrome tab found.");

  if (settings.scope === "group") {
    const gid = await findAntigravityGroupId();
    if (gid == null || tab.groupId !== gid) {
      throw new Error(
        `Tab ${tab.id} is outside the 'Antigravity' tab group (Scope = Group Only). Open a tab with browser_tabs(action="open", inGroup=true) or switch scope in the extension panel.`,
      );
    }
  } else if (settings.scope === "active") {
    if (!tab.active) {
      throw new Error(
        `Tab ${tab.id} is not the active tab (Scope = Active Tab Only). Focus it or switch scope in the extension panel.`,
      );
    }
  }

  if (isBlockedDomain(tab.url)) {
    throw new Error(`Access blocked by user's Protected Domains list for URL: ${tab.url}`);
  }
  if (!allowRestricted && isRestrictedUrl(tab.url)) {
    throw new Error(
      `Chrome forbids scripting on internal/protected page: ${tab.url || "(empty)"}. Navigate to a regular http(s) page first.`,
    );
  }
  return tab;
}

// ---------------- Human-in-the-Loop Confirmation Gate ----------------

async function maybeConfirmHighRisk(tab, action, params = {}, frameId = 0) {
  if (!settings.confirmHighRisk || params.skipConfirm === true) return;
  if (action !== "click" && action !== "type") return;

  let risk = null;
  try {
    risk = await callEngine(tab.id, "inspectRisk", { ...params, action }, frameId);
  } catch {
    return;
  }

  if (!risk?.highRisk) return;

  const id = "cfm_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6);
  const riskReason = risk.reason || "High-risk interactive element detected";
  const summary = risk.label ? `${action} "${risk.label}"` : summarizeAction(action, params);

  const approved = await new Promise((resolve) => {
    let settled = false;
    const finish = (decision) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pendingConfirmations.delete(id);
      updateBadge();
      broadcastPanelUpdate();
      resolve(Boolean(decision));
    };

    const timer = setTimeout(() => finish(false), 60000);
    pendingConfirmations.set(id, {
      id,
      action,
      summary,
      url: tab.url || "",
      riskReason,
      createdAt: Date.now(),
      resolve: finish,
    });

    chrome.action.setBadgeText({ text: "ASK" }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color: "#f59e0b" }).catch(() => {});
    broadcastPanelUpdate();
  });

  await updateBadge();

  if (!approved) {
    throw new Error("Action blocked by Human-in-the-Loop confirmation gate: " + riskReason);
  }
}

// ---------------- Cross-Frame Content Engine Helpers ----------------

async function ensureContentEngine(tabId, { frameId = 0, allFrames = false } = {}) {
  const target = allFrames ? { tabId, allFrames: true } : { tabId, frameIds: [frameId] };
  const checks = await chrome.scripting.executeScript({
    target,
    func: () => window.__AG_ENGINE_VERSION__ === "3.0.0",
  });
  const missingFrameIds = checks.filter((c) => c.result !== true).map((c) => c.frameId);
  if (missingFrameIds.length > 0) {
    await chrome.scripting.executeScript({
      target: { tabId, frameIds: missingFrameIds },
      files: ["content-engine.js"],
    });
  }
}

async function callEngine(tabId, method, args = {}, frameId = 0) {
  await ensureContentEngine(tabId, { frameId });
  const results = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    func: async (m, a) => {
      try {
        const res = await window.__AG_ENGINE__[m](a);
        return { ok: true, res };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    args: [method, args],
  });
  const payload = results?.[0]?.result;
  if (!payload) throw new Error(`Content engine returned no result for '${method}' (frame ${frameId})`);
  if (!payload.ok) throw new Error(payload.error || `Content engine error in '${method}'`);
  return payload.res;
}

async function callEngineAllFrames(tabId, method, argsBuilder) {
  await ensureContentEngine(tabId, { allFrames: true });
  const results = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: async () => {
      try {
        const isTop = window === window.top;
        return { ok: true, isTop, url: window.location.href };
      } catch (err) {
        return { ok: false, error: String(err) };
      }
    },
  });

  const frameOutputs = [];
  for (const r of results) {
    if (!r?.result?.ok) continue;
    const fId = r.frameId;
    const frameArgs = argsBuilder(fId, r.result.url);
    try {
      const out = await callEngine(tabId, method, frameArgs, fId);
      frameOutputs.push({ frameId: fId, url: r.result.url, data: out });
    } catch {
      // Skip inaccessible/blank sandboxed iframes gracefully
    }
  }
  return frameOutputs;
}

function waitForTabComplete(tabId, timeoutMs = 20000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (timedOut) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve({ timedOut });
    };
    const onUpdated = (id, changeInfo) => {
      if (id === tabId && changeInfo.status === "complete") finish(false);
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    const timer = setTimeout(() => finish(true), timeoutMs);

    chrome.tabs
      .get(tabId)
      .then((t) => {
        if (t.status === "complete") finish(false);
      })
      .catch(() => finish(true));
  });
}

// ---------------- WebMCP MAIN-World Helpers ----------------

async function discoverImperativeWebMcp(tabId) {
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      world: "MAIN",
      func: async () => {
        const contexts = [
          typeof navigator !== "undefined" ? navigator.modelContext : null,
          typeof document !== "undefined" ? document.modelContext : null,
          typeof navigator !== "undefined" ? navigator.modelContextTesting : null,
        ].filter(Boolean);

        if (contexts.length === 0) return [];

        const seen = new Set();
        const tools = [];

        const normalizeEntry = (entry, fallbackName) => {
          if (!entry || typeof entry !== "object") return null;
          const name = String(entry.name || fallbackName || "").trim();
          if (!name || seen.has(name)) return null;
          seen.add(name);
          let inputSchema = null;
          try {
            if (entry.inputSchema != null) {
              inputSchema = JSON.parse(JSON.stringify(entry.inputSchema));
            } else if (entry.parameters != null) {
              inputSchema = JSON.parse(JSON.stringify(entry.parameters));
            }
          } catch {}
          return {
            name,
            description: String(entry.description || "").slice(0, 300),
            inputSchema,
            source: "imperative",
          };
        };

        for (const ctx of contexts) {
          let raw = null;
          try {
            if (typeof ctx.listTools === "function") raw = await ctx.listTools();
            else if (typeof ctx.getTools === "function") raw = await ctx.getTools();
            else if (ctx.tools != null) raw = ctx.tools;
          } catch {
            continue;
          }
          if (!raw) continue;

          if (Array.isArray(raw)) {
            for (const item of raw) {
              const norm = normalizeEntry(item);
              if (norm) tools.push(norm);
            }
          } else if (raw instanceof Map) {
            for (const [k, v] of raw.entries()) {
              const norm = normalizeEntry(v, k);
              if (norm) tools.push(norm);
            }
          } else if (typeof raw[Symbol.iterator] === "function") {
            for (const item of raw) {
              const norm = normalizeEntry(item);
              if (norm) tools.push(norm);
            }
          } else if (typeof raw === "object") {
            if (Array.isArray(raw.tools)) {
              for (const item of raw.tools) {
                const norm = normalizeEntry(item);
                if (norm) tools.push(norm);
              }
            } else {
              for (const [k, v] of Object.entries(raw)) {
                const norm = normalizeEntry(v, k);
                if (norm) tools.push(norm);
              }
            }
          }
        }
        return tools;
      },
    });
    return Array.isArray(res?.[0]?.result) ? res[0].result : [];
  } catch {
    return [];
  }
}

async function invokeImperativeWebMcp(tabId, name, args = {}) {
  const execRes = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [0] },
    world: "MAIN",
    func: async (toolName, toolArgs) => {
      const contexts = [
        typeof navigator !== "undefined" ? navigator.modelContext : null,
        typeof document !== "undefined" ? document.modelContext : null,
        typeof navigator !== "undefined" ? navigator.modelContextTesting : null,
      ].filter(Boolean);

      const safeSerialize = (val) => {
        if (val === undefined) return null;
        try {
          return JSON.parse(JSON.stringify(val));
        } catch {
          return String(val);
        }
      };

      for (const ctx of contexts) {
        try {
          if (typeof ctx.executeTool === "function") {
            const out = await ctx.executeTool(toolName, toolArgs || {});
            return { found: true, ok: true, result: safeSerialize(out) };
          }
          if (typeof ctx.callTool === "function") {
            const out = await ctx.callTool(toolName, toolArgs || {});
            return { found: true, ok: true, result: safeSerialize(out) };
          }
          let raw = null;
          if (typeof ctx.listTools === "function") raw = await ctx.listTools();
          else if (typeof ctx.getTools === "function") raw = await ctx.getTools();
          else if (ctx.tools != null) raw = ctx.tools;

          let list = [];
          if (Array.isArray(raw)) list = raw;
          else if (raw instanceof Map) list = Array.from(raw.values());
          else if (raw && Array.isArray(raw.tools)) list = raw.tools;
          else if (raw && typeof raw === "object") list = Object.values(raw);

          const target = list.find((t) => t && t.name === toolName);
          if (target) {
            const fn =
              typeof target.execute === "function"
                ? target.execute
                : typeof target.handler === "function"
                  ? target.handler
                  : typeof target.run === "function"
                    ? target.run
                    : null;
            if (!fn) {
              return { found: true, ok: false, error: `Imperative tool '${toolName}' has no execute handler` };
            }
            const out = await fn.call(target, toolArgs || {});
            return { found: true, ok: true, result: safeSerialize(out) };
          }
        } catch (err) {
          return { found: true, ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }
      return { found: false };
    },
    args: [name, args],
  });
  return execRes?.[0]?.result || { found: false };
}

// ---------------- On-Demand chrome.debugger (CDP) Manager ----------------

const CDP_IDLE_TIMEOUT_MS = 30000;
const cdpIdleTimers = new Map();
const cdpLastActivity = new Map();

function clearCdpIdleTimer(tabId) {
  const t = cdpIdleTimers.get(tabId);
  if (t != null) {
    clearTimeout(t);
    cdpIdleTimers.delete(tabId);
  }
  cdpLastActivity.delete(tabId);
}

function touchCdpActivity(tabId) {
  if (!attachedTabs.has(tabId)) return;
  cdpLastActivity.set(tabId, Date.now());
  const prev = cdpIdleTimers.get(tabId);
  if (prev != null) clearTimeout(prev);
  cdpIdleTimers.set(
    tabId,
    setTimeout(() => {
      cdpIdleTimers.delete(tabId);
      detachCdp(tabId).catch(() => {});
    }, CDP_IDLE_TIMEOUT_MS),
  );
}

async function attachCdp(tabId) {
  if (attachedTabs.has(tabId)) {
    touchCdpActivity(tabId);
    return false;
  }
  await chrome.debugger.attach({ tabId }, "1.3");
  attachedTabs.add(tabId);
  touchCdpActivity(tabId);
  await updateBadge();
  broadcastPanelUpdate();
  return true;
}

async function detachCdp(tabId) {
  clearCdpIdleTimer(tabId);
  if (!attachedTabs.has(tabId)) return false;
  try {
    await chrome.debugger.detach({ tabId });
  } catch {}
  attachedTabs.delete(tabId);
  consoleBuffers.delete(tabId);
  networkBuffers.delete(tabId);
  await updateBadge();
  broadcastPanelUpdate();
  return true;
}

async function detachAllCdp() {
  const ids = Array.from(attachedTabs);
  for (const id of ids) await detachCdp(id);
  return ids;
}

async function sendCdp(tabId, method, params = {}) {
  await attachCdp(tabId);
  touchCdpActivity(tabId);
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

async function withEphemeralCdp(tabId, fn, { keepDebugger = false } = {}) {
  const newlyAttached = await attachCdp(tabId);
  try {
    return await fn();
  } finally {
    if (newlyAttached && !keepDebugger) {
      await detachCdp(tabId);
    } else if (attachedTabs.has(tabId)) {
      touchCdpActivity(tabId);
    }
  }
}

chrome.debugger.onDetach.addListener((source) => {
  if (source.tabId != null) {
    clearCdpIdleTimer(source.tabId);
    attachedTabs.delete(source.tabId);
    updateBadge();
    broadcastPanelUpdate();
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  clearCdpIdleTimer(tabId);
  attachedTabs.delete(tabId);
  consoleBuffers.delete(tabId);
  networkBuffers.delete(tabId);
  cachedTabText.delete(tabId);
  dialogStates.delete(tabId);
  const suffix = `:${tabId}`;
  for (const key of Array.from(lastSnapshots.keys())) {
    if (key === tabId || (typeof key === "string" && key.endsWith(suffix))) {
      lastSnapshots.delete(key);
    }
  }
});

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;
  if (tabId == null) return;

  if (method === "Runtime.consoleAPICalled") {
    if (!consoleBuffers.has(tabId)) consoleBuffers.set(tabId, []);
    const buf = consoleBuffers.get(tabId);
    const args = (params.args || []).map((a) =>
      a.value !== undefined ? a.value : a.description || a.type,
    );
    buf.push({
      ts: Date.now(),
      level: params.type || "log",
      text: args.map((v) => (typeof v === "string" ? v : JSON.stringify(v))).join(" "),
    });
    if (buf.length > 300) buf.shift();
  } else if (method === "Runtime.exceptionThrown") {
    if (!consoleBuffers.has(tabId)) consoleBuffers.set(tabId, []);
    const buf = consoleBuffers.get(tabId);
    const ex = params.exceptionDetails || {};
    buf.push({
      ts: Date.now(),
      level: "exception",
      text: ex.exception?.description || ex.text || "Uncaught exception",
    });
    if (buf.length > 300) buf.shift();
  } else if (method === "Network.requestWillBeSent") {
    if (!networkBuffers.has(tabId)) networkBuffers.set(tabId, new Map());
    const map = networkBuffers.get(tabId);
    map.set(params.requestId, {
      requestId: params.requestId,
      url: params.request?.url,
      method: params.request?.method,
      type: params.type,
      ts: Date.now(),
      status: null,
      mimeType: null,
      failed: false,
    });
    if (map.size > 300) map.delete(map.keys().next().value);
  } else if (method === "Network.responseReceived") {
    const rec = networkBuffers.get(tabId)?.get(params.requestId);
    if (rec) {
      rec.status = params.response?.status;
      rec.statusText = params.response?.statusText;
      rec.mimeType = params.response?.mimeType;
    }
  } else if (method === "Network.loadingFailed") {
    const rec = networkBuffers.get(tabId)?.get(params.requestId);
    if (rec) {
      rec.failed = true;
      rec.errorText = params.errorText;
    }
  } else if (method === "Page.javascriptDialogOpening") {
    const ds = getDialogState(tabId);
    const info = {
      type: params.type || "alert",
      message: params.message || "",
      url: params.url || "",
      defaultPrompt: params.defaultPrompt,
      hasBrowserHandler: Boolean(params.hasBrowserHandler),
      ts: Date.now(),
    };
    ds.activeDialog = info;
    ds.lastDialog = info;
    if (ds.autoAction === "accept" || ds.autoAction === "dismiss") {
      const accept = ds.autoAction === "accept";
      chrome.debugger
        .sendCommand({ tabId }, "Page.handleJavaScriptDialog", { accept })
        .then(() => {
          ds.activeDialog = null;
          if (ds.lastDialog) ds.lastDialog.autoHandled = ds.autoAction;
        })
        .catch(() => {});
    }
  } else if (method === "Page.javascriptDialogClosed") {
    const ds = getDialogState(tabId);
    ds.activeDialog = null;
    if (ds.lastDialog) {
      ds.lastDialog.closed = true;
      ds.lastDialog.result = params.result;
      ds.lastDialog.userInput = params.userInput;
    }
  }
});

// ---------------- Snapshot Diff, AXTree & MicroDiff Helpers ----------------

function stripRefPrefix(line) {
  return line.replace(/^\[[^\]]+\]\s*/, "");
}

function buildSnapshotDiff(prev, curr) {
  if (!prev) return null;
  const prevSet = new Set(prev.lines.map(stripRefPrefix));
  const currSet = new Set(curr.lines.map(stripRefPrefix));

  const added = curr.lines.filter((l) => !prevSet.has(stripRefPrefix(l)));
  const removed = prev.lines.filter((l) => !currSet.has(stripRefPrefix(l)));
  return {
    urlChanged: prev.url !== curr.url,
    titleChanged: prev.title !== curr.title,
    addedCount: added.length,
    removedCount: removed.length,
    unchangedCount: curr.lines.length - added.length,
    added: added.join("\n"),
    removed: removed.slice(0, 60).join("\n"),
  };
}

function formatAxTreeNodes(nodes = [], maxElements = 150) {
  const skippedRoles = new Set([
    "none",
    "generic",
    "GenericContainer",
    "InlineTextBox",
    "LineBreak",
    "LayoutTable",
    "LayoutTableRow",
    "LayoutTableCell",
    "RootWebArea",
    "WebArea",
  ]);

  const byId = new Map();
  for (const n of nodes) {
    if (n && n.nodeId != null) byId.set(n.nodeId, n);
  }

  const lines = [];
  const visited = new Set();
  let axIndex = 0;

  const cleanStr = (s, max = 90) => {
    const str = String(s || "").replace(/\s+/g, " ").trim();
    return str.length > max ? str.slice(0, max - 1) + "…" : str;
  };

  const visit = (node) => {
    if (!node || visited.has(node.nodeId) || lines.length >= maxElements) return;
    visited.add(node.nodeId);

    const role = String(node.role?.value || "");
    const name = cleanStr(node.name?.value, 100);
    const val = cleanStr(node.value?.value, 80);

    const props = {};
    for (const p of node.properties || []) {
      if (p?.name) props[p.name] = p.value?.value;
    }

    const shouldSkip =
      Boolean(node.ignored) ||
      !role ||
      skippedRoles.has(role) ||
      (role === "StaticText" && !name) ||
      (role === "paragraph" && !name && !val) ||
      (role === "section" && !name && !val) ||
      (role === "group" && !name && !val);

    if (!shouldSkip && (name || val || role !== "StaticText")) {
      const flags = [];
      if (props.focused === true) flags.push("focused");
      if (props.disabled === true) flags.push("disabled");
      if (props.checked === true || props.checked === "true") flags.push("checked");
      else if (props.checked === "mixed") flags.push("mixed");
      if (props.expanded === true) flags.push("expanded");
      else if (props.expanded === false) flags.push("collapsed");
      if (props.selected === true) flags.push("selected");
      if (props.required === true) flags.push("required");
      if (props.readonly === true) flags.push("readonly");
      if (props.modal === true) flags.push("modal");
      if (props.level != null) flags.push(`L${props.level}`);

      axIndex += 1;
      let line = `[ax${axIndex}] ${role}`;
      if (name) line += ` "${name.replace(/"/g, "'")}"`;
      if (val && val !== name) line += ` val="${val.replace(/"/g, "'")}"`;
      if (flags.length > 0) line += ` (${flags.join(", ")})`;
      lines.push(line);
    }

    for (const cid of node.childIds || []) {
      const child = byId.get(cid);
      if (child) visit(child);
    }
  };

  if (nodes.length > 0) {
    visit(nodes[0]);
    for (const n of nodes) {
      if (lines.length >= maxElements) break;
      if (!visited.has(n.nodeId)) visit(n);
    }
  }

  return lines;
}

function shouldRunMicroDiff(params = {}) {
  return params.microDiff === true || (params.microDiff !== false && settings.autoMicroDiff && !params.includeSnapshot);
}

async function buildMicroDiff(tabId, prevUrl, clientId = "default") {
  try {
    await callEngine(tabId, "waitForSettle", { idleMs: 100, maxMs: 220 }, 0);
  } catch {
    await new Promise((r) => setTimeout(r, 80));
  }

  let latest;
  try {
    latest = await chrome.tabs.get(tabId);
  } catch {
    return null;
  }

  const newUrl = latest.url || "";
  if (isRestrictedUrl(newUrl)) {
    return {
      urlChanged: newUrl !== prevUrl,
      newUrl,
      hasModal: false,
      addedCount: 0,
      removedCount: 0,
      added: "",
    };
  }

  try {
    const snap = await callEngine(
      tabId,
      "snapshot",
      {
        viewportOnly: true,
        maxElements: 80,
        includeText: false,
        sanitize: settings.injectionFirewall,
        refPrefix: "",
      },
      0,
    );
    const key = snapshotKey(clientId, tabId);
    const prev = lastSnapshots.get(key);
    const currRecord = {
      url: snap.url || newUrl,
      title: snap.title || latest.title || "",
      lines: snap.lines || [],
    };
    lastSnapshots.set(key, currRecord);

    const diff = buildSnapshotDiff(prev, currRecord);
    const addedText = diff ? diff.added : currRecord.lines.join("\n");
    return {
      urlChanged: currRecord.url !== prevUrl,
      newUrl: currRecord.url,
      hasModal: Boolean(snap.hasModal),
      addedCount: diff ? diff.addedCount : currRecord.lines.length,
      removedCount: diff ? diff.removedCount : 0,
      added: addedText.slice(0, 1200),
    };
  } catch {
    return {
      urlChanged: newUrl !== prevUrl,
      newUrl,
      hasModal: false,
      addedCount: 0,
      removedCount: 0,
      added: "",
    };
  }
}

// ---------------- Core Snapshot Runner ----------------

async function runSnapshot(tab, params = {}, clientId = "default") {
  const key = snapshotKey(clientId, tab.id);

  if (params.mode === "axtree") {
    const maxElements = params.maxElements ?? 120;
    const axRes = await withEphemeralCdp(
      tab.id,
      () => sendCdp(tab.id, "Accessibility.getFullAXTree", { depth: params.depth || 6 }),
      { keepDebugger: params.keepDebugger },
    );
    const lines = formatAxTreeNodes(axRes?.nodes || [], maxElements);
    const prev = lastSnapshots.get(key);
    const currRecord = { url: tab.url || "", title: tab.title || "", lines };
    lastSnapshots.set(key, currRecord);

    cachedTabText.set(tab.id, {
      title: tab.title || "",
      url: tab.url || "",
      snippet: lines.join(" ").slice(0, 1500),
      ts: Date.now(),
    });

    let webMcpTools = null;
    if (params.includeWebMcp !== false) {
      const impTools = await discoverImperativeWebMcp(tab.id);
      let declTools = [];
      try {
        const declRes = await callEngine(tab.id, "discoverDeclarativeWebMcp", {}, 0);
        const list = Array.isArray(declRes) ? declRes : Array.isArray(declRes?.tools) ? declRes.tools : [];
        declTools = list.map((t) => ({ ...t, source: t.source || "declarative" }));
      } catch {}
      const seen = new Set();
      const merged = [];
      for (const t of [...impTools, ...declTools]) {
        if (!t?.name || seen.has(t.name)) continue;
        seen.add(t.name);
        merged.push(t);
      }
      if (merged.length > 0) webMcpTools = merged;
    }

    if (params.diff && prev) {
      const out = {
        tabId: tab.id,
        mode: "axtree_diff",
        url: tab.url,
        title: tab.title,
        nodeCount: (axRes?.nodes || []).length,
        elementCount: lines.length,
        diff: buildSnapshotDiff(prev, currRecord),
      };
      if (webMcpTools) out.webMcpTools = webMcpTools;
      return out;
    }

    const out = {
      tabId: tab.id,
      mode: "axtree",
      url: tab.url,
      title: tab.title,
      nodeCount: (axRes?.nodes || []).length,
      elementCount: lines.length,
      elements: lines.join("\n"),
    };
    if (webMcpTools) out.webMcpTools = webMcpTools;
    return out;
  }

  const includeFrames = params.includeFrames !== false && !params.selector;
  const maxElements = params.maxElements ?? 120;
  const sanitize = settings.injectionFirewall;

  let mainSnap = null;
  const allLines = [];
  let totalElements = 0;
  let frameCount = 1;
  const allInjectionWarnings = [];

  if (includeFrames) {
    const frameResults = await callEngineAllFrames(tab.id, "snapshot", (frameId) => ({
      ...params,
      sanitize,
      includeText: frameId === 0 ? params.includeText !== false : false,
      maxElements: frameId === 0 ? maxElements : Math.min(40, maxElements),
      refPrefix: frameId === 0 ? "" : `f${frameId}:`,
    }));

    const top = frameResults.find((f) => f.frameId === 0);
    if (!top) throw new Error("Failed to snapshot main frame");
    mainSnap = top.data;
    allLines.push(...(mainSnap.lines || []));
    totalElements += mainSnap.elementCount || 0;
    if (Array.isArray(mainSnap.security?.injectionWarnings)) {
      allInjectionWarnings.push(...mainSnap.security.injectionWarnings);
    }

    const subframes = frameResults.filter(
      (f) => f.frameId !== 0 && f.data && f.data.elementCount > 0,
    );
    frameCount = 1 + subframes.length;
    for (const sf of subframes) {
      allLines.push(`--- iframe [f${sf.frameId}] ${sf.url} ---`);
      allLines.push(...(sf.data.lines || []));
      totalElements += sf.data.elementCount || 0;
      if (Array.isArray(sf.data.security?.injectionWarnings)) {
        allInjectionWarnings.push(...sf.data.security.injectionWarnings);
      }
    }
  } else {
    mainSnap = await callEngine(tab.id, "snapshot", { ...params, sanitize, refPrefix: "" }, 0);
    allLines.push(...(mainSnap.lines || []));
    totalElements = mainSnap.elementCount || 0;
    if (Array.isArray(mainSnap.security?.injectionWarnings)) {
      allInjectionWarnings.push(...mainSnap.security.injectionWarnings);
    }
  }

  if (allInjectionWarnings.length > 0) {
    injectionAlertsCount += allInjectionWarnings.length;
    broadcastPanelUpdate();
  }

  let webMcpTools = null;
  if (params.includeWebMcp !== false) {
    const impTools = await discoverImperativeWebMcp(tab.id);
    const declTools = Array.isArray(mainSnap.webMcpDeclarative)
      ? mainSnap.webMcpDeclarative.map((t) => ({ ...t, source: t.source || "declarative" }))
      : [];
    const seen = new Set();
    const merged = [];
    for (const t of [...impTools, ...declTools]) {
      if (!t?.name || seen.has(t.name)) continue;
      seen.add(t.name);
      merged.push(t);
    }
    if (merged.length > 0) webMcpTools = merged;
  }

  cachedTabText.set(tab.id, {
    title: mainSnap.title || tab.title || "",
    url: mainSnap.url || tab.url || "",
    snippet: String(mainSnap.text || allLines.join(" ")).slice(0, 1500),
    ts: Date.now(),
  });

  const prev = lastSnapshots.get(key);
  const currRecord = { url: mainSnap.url, title: mainSnap.title, lines: allLines };
  lastSnapshots.set(key, currRecord);

  if (params.diff && prev) {
    const diff = buildSnapshotDiff(prev, currRecord);
    const out = {
      tabId: tab.id,
      mode: "diff",
      url: mainSnap.url,
      title: mainSnap.title,
      hasModal: mainSnap.hasModal,
      frameCount,
      elementCount: totalElements,
      diff,
    };
    if (allInjectionWarnings.length > 0) {
      out.security = { injectionWarnings: allInjectionWarnings, firewallActive: sanitize };
    }
    if (webMcpTools) out.webMcpTools = webMcpTools;
    return out;
  }

  const out = {
    tabId: tab.id,
    url: mainSnap.url,
    title: mainSnap.title,
    viewport: mainSnap.viewport,
    hasModal: mainSnap.hasModal,
    frameCount,
    elementCount: totalElements,
    truncated: mainSnap.truncated,
    elements: allLines.join("\n"),
    text: mainSnap.text,
  };
  if (allInjectionWarnings.length > 0) {
    out.security = { injectionWarnings: allInjectionWarnings, firewallActive: sanitize };
  }
  if (webMcpTools) out.webMcpTools = webMcpTools;
  return out;
}

// ---------------- Downloads Formatting Helper ----------------

function formatDownloadItem(d) {
  return {
    id: d.id,
    filename: d.filename || "",
    url: d.finalUrl || d.url || "",
    mime: d.mime || "",
    fileSize: d.fileSize,
    bytesReceived: d.bytesReceived,
    state: d.state,
    startTime: d.startTime,
    endTime: d.endTime || null,
    error: d.error || null,
  };
}

// ---------------- Core Action Router ----------------

async function handleAction(action, params = {}, ctx = {}) {
  const clientId = ctx.clientId || "default";

  if (action === "status") {
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return {
      ...getPublicState(),
      activeTab: active
        ? { id: active.id, title: active.title, url: active.url, groupId: active.groupId }
        : null,
    };
  }

  if (action === "recording") {
    const op = params.action || "get";
    if (op === "start") {
      recordingActive = true;
      if (params.clear) recordedSteps.length = 0;
      broadcastPanelUpdate();
      return { recording: true, stepCount: recordedSteps.length };
    }
    if (op === "stop") {
      recordingActive = false;
      broadcastPanelUpdate();
      return { recording: false, stepCount: recordedSteps.length, steps: recordedSteps.slice() };
    }
    if (op === "clear") {
      recordedSteps.length = 0;
      broadcastPanelUpdate();
      return { recording: recordingActive, stepCount: 0, cleared: true };
    }
    if (op === "get") {
      return { recording: recordingActive, stepCount: recordedSteps.length, steps: recordedSteps.slice() };
    }
    throw new Error(`Unknown recording action: ${op}`);
  }

  if (action === "tabs") {
    const op = params.action || "list";
    if (settings.paused && !["list", "groups", "search"].includes(op)) {
      throw new Error("Automation is PAUSED in the Antigravity Chrome extension panel.");
    }
    if (op === "list") {
      const gid = await findAntigravityGroupId();
      const tabs = await chrome.tabs.query({});
      const limit = params.limit != null ? Math.min(Math.max(Number(params.limit) || 200, 1), 200) : null;
      const sliced = limit != null ? tabs.slice(0, limit) : tabs;
      return {
        antigravityGroupId: gid,
        tabs: sliced.map((t) => ({
          id: t.id,
          windowId: t.windowId,
          active: t.active,
          groupId: t.groupId,
          title: t.title,
          url: t.url,
          inAntigravityGroup: gid != null && t.groupId === gid,
          cdpAttached: attachedTabs.has(t.id),
        })),
      };
    }
    if (op === "groups") {
      const [groups, tabs] = await Promise.all([
        chrome.tabGroups.query({}),
        chrome.tabs.query({}),
      ]);
      const counts = new Map();
      for (const t of tabs) {
        if (t.groupId != null && t.groupId !== -1) {
          counts.set(t.groupId, (counts.get(t.groupId) || 0) + 1);
        }
      }
      return {
        groups: groups.map((g) => ({
          id: g.id,
          title: g.title || "",
          color: g.color,
          collapsed: Boolean(g.collapsed),
          windowId: g.windowId,
          tabCount: counts.get(g.id) || 0,
        })),
      };
    }
    if (op === "search") {
      const rawQuery = String(params.query || "").trim();
      const limit = Math.min(Math.max(Number(params.limit) || 15, 1), 200);
      const includeContent = params.includeContent !== false;
      const queryLower = rawQuery.toLowerCase();
      const tokens = queryLower.split(/\s+/).filter(Boolean);

      const [tabs, groups] = await Promise.all([
        chrome.tabs.query({}),
        chrome.tabGroups.query({}).catch(() => []),
      ]);
      const groupTitleById = new Map();
      for (const g of groups) groupTitleById.set(g.id, g.title || "");

      const scored = [];
      for (const t of tabs) {
        const title = String(t.title || "");
        const url = String(t.url || "");
        const groupTitle = t.groupId != null && t.groupId !== -1 ? groupTitleById.get(t.groupId) || "" : "";
        const cached = includeContent ? cachedTabText.get(t.id) : null;
        const snippet = cached?.snippet || "";

        const titleL = title.toLowerCase();
        const urlL = url.toLowerCase();
        const groupL = groupTitle.toLowerCase();
        const snippetL = snippet.toLowerCase();

        let score = 0;
        const matchedIn = new Set();

        if (tokens.length === 0) {
          score = t.active ? 2 : 1;
        } else {
          if (titleL.includes(queryLower)) {
            score += 8;
            matchedIn.add("title");
          }
          if (urlL.includes(queryLower)) {
            score += 6;
            matchedIn.add("url");
          }
          if (groupL && groupL.includes(queryLower)) {
            score += 5;
            matchedIn.add("group");
          }
          if (snippetL && snippetL.includes(queryLower)) {
            score += 4;
            matchedIn.add("content");
          }

          let tokenHits = 0;
          for (const tok of tokens) {
            let hit = false;
            if (titleL.includes(tok)) {
              score += 4;
              matchedIn.add("title");
              hit = true;
            }
            if (urlL.includes(tok)) {
              score += 3;
              matchedIn.add("url");
              hit = true;
            }
            if (groupL && groupL.includes(tok)) {
              score += 2;
              matchedIn.add("group");
              hit = true;
            }
            if (snippetL && snippetL.includes(tok)) {
              score += 2;
              matchedIn.add("content");
              hit = true;
            }
            if (hit) tokenHits += 1;
          }
          if (tokens.length > 1 && tokenHits === tokens.length) {
            score += 4;
          }
        }

        if (tokens.length === 0 || score > 0) {
          scored.push({
            id: t.id,
            windowId: t.windowId,
            active: t.active,
            title,
            url,
            groupId: t.groupId,
            groupTitle: groupTitle || null,
            score,
            matchedIn: Array.from(matchedIn),
            ...(snippet && matchedIn.has("content") ? { snippet: snippet.slice(0, 220) } : {}),
          });
        }
      }

      scored.sort((a, b) => b.score - a.score || (b.active ? 1 : 0) - (a.active ? 1 : 0));
      const top = scored.slice(0, limit);
      return { query: rawQuery, count: top.length, matches: top };
    }
    if (op === "open") {
      const url = params.url || "about:blank";
      if (isBlockedDomain(url)) throw new Error(`Opening blocked domain is not allowed: ${url}`);
      const created = await chrome.tabs.create({ url, active: params.active !== false });
      let groupId = null;
      if (params.inGroup !== false) groupId = await addTabToAntigravityGroup(created.id);
      if (url !== "about:blank") await waitForTabComplete(created.id, 15000);
      const latest = await chrome.tabs.get(created.id);
      return { tabId: latest.id, url: latest.url, title: latest.title, groupId };
    }
    if (op === "focus") {
      const tab = await chrome.tabs.get(params.tabId);
      await chrome.windows.update(tab.windowId, { focused: true });
      await chrome.tabs.update(tab.id, { active: true });
      return { focused: true, tabId: tab.id, url: tab.url, title: tab.title };
    }
    if (op === "close") {
      await detachCdp(params.tabId);
      await chrome.tabs.remove(params.tabId);
      return { closed: true, tabId: params.tabId };
    }
    if (op === "reload") {
      const tab = await resolveTargetTab(params.tabId, { allowRestricted: true });
      await chrome.tabs.reload(tab.id, { bypassCache: Boolean(params.bypassCache) });
      await waitForTabComplete(tab.id, 15000);
      const updated = await chrome.tabs.get(tab.id);
      return { reloaded: true, tabId: updated.id, url: updated.url, title: updated.title };
    }
    if (op === "group") {
      const tab = await resolveTargetTab(params.tabId, { allowRestricted: true });
      const groupId = await addTabToAntigravityGroup(tab.id);
      return { grouped: true, tabId: tab.id, groupId };
    }
    throw new Error(`Unknown tabs action: ${op}`);
  }

  if (action === "navigate") {
    const tab = await resolveTargetTab(params.tabId, { allowRestricted: true });
    const dir = params.direction || "url";
    if (dir === "back") await chrome.tabs.goBack(tab.id);
    else if (dir === "forward") await chrome.tabs.goForward(tab.id);
    else if (dir === "reload") await chrome.tabs.reload(tab.id);
    else {
      if (!params.url) throw new Error("url is required for navigate");
      if (isBlockedDomain(params.url)) {
        throw new Error(`Navigation blocked by Protected Domains list: ${params.url}`);
      }
      await chrome.tabs.update(tab.id, { url: params.url });
    }

    if (params.waitUntil !== "none") {
      await new Promise((r) => setTimeout(r, 150));
      await waitForTabComplete(tab.id, params.timeoutMs || 20000);
    }
    const updated = await chrome.tabs.get(tab.id);
    recordActionStep("navigate", params, updated.url);
    const out = { tabId: updated.id, url: updated.url, title: updated.title, status: updated.status };
    if (params.includeSnapshot && !isRestrictedUrl(updated.url)) {
      out.snapshot = await runSnapshot(
        updated,
        { viewportOnly: true, maxElements: 90, includeText: true },
        clientId,
      );
    }
    return out;
  }

  if (action === "snapshot") {
    const tab = await resolveTargetTab(params.tabId);
    return runSnapshot(tab, params, clientId);
  }

  if (action === "find") {
    const tab = await resolveTargetTab(params.tabId);
    if (params.includeFrames !== false) {
      const all = await callEngineAllFrames(tab.id, "find", (frameId) => ({
        ...params,
        refPrefix: frameId === 0 ? "" : `f${frameId}:`,
      }));
      const matches = [];
      for (const f of all) {
        if (f.data?.matches?.length) matches.push(...f.data.matches);
      }
      return { tabId: tab.id, count: matches.length, matches: matches.join("\n") };
    }
    const res = await callEngine(tab.id, "find", { ...params, refPrefix: "" }, 0);
    return { tabId: tab.id, count: res.count, matches: res.matches.join("\n") };
  }

  if (action === "read_page") {
    const tab = await resolveTargetTab(params.tabId);
    const data = await callEngine(
      tab.id,
      "readPage",
      { ...params, sanitize: settings.injectionFirewall },
      params.frameId ?? 0,
    );
    if (Array.isArray(data?.security?.injectionWarnings) && data.security.injectionWarnings.length > 0) {
      injectionAlertsCount += data.security.injectionWarnings.length;
      broadcastPanelUpdate();
    }
    cachedTabText.set(tab.id, {
      title: data.title || tab.title || "",
      url: data.url || tab.url || "",
      snippet: String(data.markdown || data.text || data.content || "").slice(0, 1500),
      ts: Date.now(),
    });
    return { tabId: tab.id, ...data };
  }

  if (action === "click") {
    const tab = await resolveTargetTab(params.tabId);
    const prevUrl = tab.url || "";
    const { frameId, localRef } = parseRefTarget(params.ref, params.frameId);
    const targetOpts = { ...params, ref: localRef, highlight: settings.highlight };
    const hasCoords = typeof params.x === "number" && typeof params.y === "number";

    await maybeConfirmHighRisk(tab, "click", targetOpts, frameId);

    let res;
    if (params.trusted && frameId === 0) {
      const pt = hasCoords
        ? { x: params.x, y: params.y }
        : await callEngine(tab.id, "getElementPoint", targetOpts, 0);
      const btn = params.rightClick ? "right" : "left";
      const clickCount = params.doubleClick ? 2 : 1;
      await withEphemeralCdp(
        tab.id,
        async () => {
          await sendCdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y });
          await sendCdp(tab.id, "Input.dispatchMouseEvent", {
            type: "mousePressed",
            x: pt.x,
            y: pt.y,
            button: btn,
            clickCount,
          });
          await sendCdp(tab.id, "Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x: pt.x,
            y: pt.y,
            button: btn,
            clickCount,
          });
        },
        { keepDebugger: params.keepDebugger },
      );
      res = { clicked: true, trusted: true, ...pt };
    } else {
      res = await callEngine(tab.id, "click", targetOpts, frameId);
    }

    recordActionStep("click", params, prevUrl);

    if (params.waitAfterMs) await new Promise((r) => setTimeout(r, params.waitAfterMs));
    if (params.includeSnapshot) {
      const latest = await chrome.tabs.get(tab.id);
      if (!isRestrictedUrl(latest.url)) {
        res.snapshot = await runSnapshot(
          latest,
          { viewportOnly: true, maxElements: 80, includeText: false },
          clientId,
        );
      }
    } else if (shouldRunMicroDiff(params)) {
      res.microDiff = await buildMicroDiff(tab.id, prevUrl, clientId);
    }
    return { tabId: tab.id, frameId, ...res };
  }

  if (action === "hover") {
    const tab = await resolveTargetTab(params.tabId);
    const prevUrl = tab.url || "";
    const { frameId, localRef } = parseRefTarget(params.ref, params.frameId);
    const targetOpts = { ...params, ref: localRef, highlight: settings.highlight };
    const hasCoords = typeof params.x === "number" && typeof params.y === "number";

    let res;
    if (params.trusted && frameId === 0) {
      const pt = hasCoords
        ? { x: params.x, y: params.y }
        : await callEngine(tab.id, "getElementPoint", targetOpts, 0);
      await withEphemeralCdp(
        tab.id,
        async () => {
          await sendCdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y });
        },
        { keepDebugger: params.keepDebugger },
      );
      res = { hovered: true, trusted: true, ...pt };
    } else {
      res = await callEngine(tab.id, "hover", targetOpts, frameId);
    }

    recordActionStep("hover", params, prevUrl);

    if (params.waitAfterMs) await new Promise((r) => setTimeout(r, params.waitAfterMs));
    if (params.includeSnapshot) {
      res.snapshot = await runSnapshot(
        tab,
        { viewportOnly: true, maxElements: 80, includeText: false },
        clientId,
      );
    } else if (shouldRunMicroDiff(params)) {
      res.microDiff = await buildMicroDiff(tab.id, prevUrl, clientId);
    }
    return { tabId: tab.id, frameId, ...res };
  }

  if (action === "drag") {
    const tab = await resolveTargetTab(params.tabId);
    const prevUrl = tab.url || "";
    const src = parseRefTarget(params.sourceRef, 0);
    const dst = parseRefTarget(params.targetRef, src.frameId);
    const hasSourceCoords = typeof params.sourceX === "number" && typeof params.sourceY === "number";
    const hasTargetCoords = typeof params.targetX === "number" && typeof params.targetY === "number";

    let out;
    if (params.trusted !== false && src.frameId === 0 && dst.frameId === 0) {
      const p1 = hasSourceCoords
        ? { x: params.sourceX, y: params.sourceY }
        : await callEngine(
            tab.id,
            "getElementPoint",
            { ref: src.localRef, selector: params.sourceSelector, highlight: settings.highlight },
            0,
          );
      let x2 = p1.x + (Number(params.deltaX) || 0);
      let y2 = p1.y + (Number(params.deltaY) || 0);
      if (hasTargetCoords) {
        x2 = params.targetX;
        y2 = params.targetY;
      } else if (dst.localRef != null || params.targetSelector) {
        const p2 = await callEngine(
          tab.id,
          "getElementPoint",
          { ref: dst.localRef, selector: params.targetSelector, highlight: settings.highlight },
          0,
        );
        x2 = p2.x;
        y2 = p2.y;
      }
      const steps = Math.min(Math.max(Number(params.steps) || 10, 2), 30);
      await withEphemeralCdp(
        tab.id,
        async () => {
          await sendCdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x: p1.x, y: p1.y });
          await sendCdp(tab.id, "Input.dispatchMouseEvent", {
            type: "mousePressed",
            x: p1.x,
            y: p1.y,
            button: "left",
            clickCount: 1,
          });
          for (let i = 1; i <= steps; i++) {
            const cx = Math.round(p1.x + ((x2 - p1.x) * i) / steps);
            const cy = Math.round(p1.y + ((y2 - p1.y) * i) / steps);
            await sendCdp(tab.id, "Input.dispatchMouseEvent", {
              type: "mouseMoved",
              x: cx,
              y: cy,
              buttons: 1,
            });
            await new Promise((r) => setTimeout(r, 12));
          }
          await sendCdp(tab.id, "Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x: x2,
            y: y2,
            button: "left",
            clickCount: 1,
          });
        },
        { keepDebugger: params.keepDebugger },
      );
      out = { tabId: tab.id, dragged: true, trusted: true, from: { x: p1.x, y: p1.y }, to: { x: x2, y: y2 } };
    } else {
      const res = await callEngine(
        tab.id,
        "dragSynthetic",
        { ...params, sourceRef: src.localRef, targetRef: dst.localRef },
        src.frameId,
      );
      out = { tabId: tab.id, ...res };
    }

    recordActionStep("drag", params, prevUrl);

    if (shouldRunMicroDiff(params)) {
      out.microDiff = await buildMicroDiff(tab.id, prevUrl, clientId);
    }
    return out;
  }

  if (action === "type") {
    const tab = await resolveTargetTab(params.tabId);
    const prevUrl = tab.url || "";
    const { frameId, localRef } = parseRefTarget(params.ref, params.frameId);
    const targetOpts = { ...params, ref: localRef, highlight: settings.highlight };

    await maybeConfirmHighRisk(tab, "type", targetOpts, frameId);

    let out;
    if (params.trusted && frameId === 0) {
      const pt = await callEngine(tab.id, "getElementPoint", targetOpts, 0);
      await withEphemeralCdp(
        tab.id,
        async () => {
          await sendCdp(tab.id, "Input.dispatchMouseEvent", {
            type: "mousePressed",
            x: pt.x,
            y: pt.y,
            button: "left",
            clickCount: 1,
          });
          await sendCdp(tab.id, "Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x: pt.x,
            y: pt.y,
            button: "left",
            clickCount: 1,
          });
          if (params.clear !== false) {
            await sendCdp(tab.id, "Input.dispatchKeyEvent", {
              type: "keyDown",
              modifiers: 2,
              key: "a",
              code: "KeyA",
              windowsVirtualKeyCode: 65,
            });
            await sendCdp(tab.id, "Input.dispatchKeyEvent", {
              type: "keyUp",
              modifiers: 2,
              key: "a",
              code: "KeyA",
              windowsVirtualKeyCode: 65,
            });
            await sendCdp(tab.id, "Input.dispatchKeyEvent", {
              type: "keyDown",
              key: "Backspace",
              code: "Backspace",
              windowsVirtualKeyCode: 8,
            });
            await sendCdp(tab.id, "Input.dispatchKeyEvent", {
              type: "keyUp",
              key: "Backspace",
              code: "Backspace",
              windowsVirtualKeyCode: 8,
            });
          }
          await sendCdp(tab.id, "Input.insertText", { text: params.text });
          if (params.submit) {
            await sendCdp(tab.id, "Input.dispatchKeyEvent", {
              type: "keyDown",
              key: "Enter",
              code: "Enter",
              windowsVirtualKeyCode: 13,
            });
            await sendCdp(tab.id, "Input.dispatchKeyEvent", {
              type: "keyUp",
              key: "Enter",
              code: "Enter",
              windowsVirtualKeyCode: 13,
            });
          }
        },
        { keepDebugger: params.keepDebugger },
      );
      out = { tabId: tab.id, frameId, typed: true, trusted: true, length: (params.text || "").length };
    } else {
      const res = await callEngine(tab.id, "typeText", targetOpts, frameId);
      out = { tabId: tab.id, frameId, ...res };
    }

    recordActionStep("type", params, prevUrl);

    if (shouldRunMicroDiff(params)) {
      out.microDiff = await buildMicroDiff(tab.id, prevUrl, clientId);
    }
    return out;
  }

  if (action === "select") {
    const tab = await resolveTargetTab(params.tabId);
    const prevUrl = tab.url || "";
    const { frameId, localRef } = parseRefTarget(params.ref, params.frameId);
    const res = await callEngine(
      tab.id,
      "selectOption",
      { ...params, ref: localRef, highlight: settings.highlight },
      frameId,
    );
    recordActionStep("select", params, prevUrl);
    const out = { tabId: tab.id, frameId, ...res };
    if (shouldRunMicroDiff(params)) {
      out.microDiff = await buildMicroDiff(tab.id, prevUrl, clientId);
    }
    return out;
  }

  if (action === "press_key") {
    const tab = await resolveTargetTab(params.tabId);
    const prevUrl = tab.url || "";
    const { frameId, localRef } = parseRefTarget(params.ref, params.frameId);
    let out;
    if (params.trusted && frameId === 0) {
      let pt = null;
      if (localRef != null || params.selector) {
        pt = await callEngine(
          tab.id,
          "getElementPoint",
          { ref: localRef, selector: params.selector, highlight: false },
          0,
        );
      }
      const keyName = String(params.key || "Enter").split("+").pop();
      await withEphemeralCdp(
        tab.id,
        async () => {
          if (pt) {
            await sendCdp(tab.id, "Input.dispatchMouseEvent", {
              type: "mousePressed",
              x: pt.x,
              y: pt.y,
              button: "left",
              clickCount: 1,
            });
            await sendCdp(tab.id, "Input.dispatchMouseEvent", {
              type: "mouseReleased",
              x: pt.x,
              y: pt.y,
              button: "left",
              clickCount: 1,
            });
          }
          await sendCdp(tab.id, "Input.dispatchKeyEvent", { type: "keyDown", key: keyName });
          await sendCdp(tab.id, "Input.dispatchKeyEvent", { type: "keyUp", key: keyName });
        },
        { keepDebugger: params.keepDebugger },
      );
      out = { tabId: tab.id, pressed: params.key, trusted: true };
    } else {
      const res = await callEngine(tab.id, "pressKey", { ...params, ref: localRef }, frameId);
      out = { tabId: tab.id, frameId, ...res };
    }
    recordActionStep("press_key", params, prevUrl);
    if (shouldRunMicroDiff(params)) {
      out.microDiff = await buildMicroDiff(tab.id, prevUrl, clientId);
    }
    return out;
  }

  if (action === "scroll") {
    const tab = await resolveTargetTab(params.tabId);
    const prevUrl = tab.url || "";
    const { frameId, localRef } = parseRefTarget(params.ref, params.frameId);
    const res = await callEngine(tab.id, "scroll", { ...params, ref: localRef }, frameId);
    recordActionStep("scroll", params, prevUrl);
    const out = { tabId: tab.id, frameId, ...res };
    if (shouldRunMicroDiff(params)) {
      out.microDiff = await buildMicroDiff(tab.id, prevUrl, clientId);
    }
    return out;
  }

  if (action === "upload") {
    if (!Array.isArray(params.files) || params.files.length === 0) {
      throw new Error("files must be a non-empty array of absolute file paths for upload");
    }
    const tab = await resolveTargetTab(params.tabId);
    const prevUrl = tab.url || "";
    const { frameId, localRef } = parseRefTarget(params.ref, params.frameId);
    const hasRef = localRef != null;
    const uploadId = hasRef ? `ag_up_${Date.now()}_${Math.random().toString(36).slice(2, 8)}` : null;

    if (!hasRef && !params.selector) {
      throw new Error("Either ref or selector is required for upload");
    }

    if (hasRef) {
      await ensureContentEngine(tab.id, { frameId });
      const tagRes = await chrome.scripting.executeScript({
        target: { tabId: tab.id, frameIds: [frameId] },
        func: (refNum, sel, uid) => {
          const resolveInput = (candidate) => {
            if (!candidate) return null;
            if (candidate.tagName === "INPUT" && candidate.type === "file") return candidate;
            if (candidate.tagName === "LABEL") {
              if (candidate.htmlFor) {
                const byFor = document.getElementById(candidate.htmlFor);
                if (byFor && byFor.tagName === "INPUT" && byFor.type === "file") return byFor;
              }
              const nested = candidate.querySelector?.('input[type="file"]');
              if (nested) return nested;
            }
            const childInput = candidate.querySelector?.('input[type="file"]');
            if (childInput) return childInput;
            return candidate;
          };

          let el = null;
          if (typeof window.__AG_ENGINE__?.tagFileInput === "function") {
            const r = window.__AG_ENGINE__.tagFileInput({ ref: refNum, selector: sel, uploadId: uid });
            if (r?.tagged) return r;
          }
          if (typeof window.__AG_ENGINE__?.resolveElement === "function") {
            el = resolveInput(window.__AG_ENGINE__.resolveElement({ ref: refNum, selector: sel }));
          } else if (typeof window.__AG_ENGINE__?.getElement === "function") {
            el = resolveInput(window.__AG_ENGINE__.getElement(refNum));
          }
          if (!el && sel) {
            el = resolveInput(document.querySelector(sel));
          }
          if (!el && refNum != null) {
            el = resolveInput(document.querySelector(`[data-ag-ref="${refNum}"]`));
          }
          if (!el && typeof window.__AG_ENGINE__?.getElementPoint === "function") {
            try {
              const pt = window.__AG_ENGINE__.getElementPoint({ ref: refNum, highlight: false });
              if (pt && typeof pt.x === "number" && typeof pt.y === "number") {
                el = resolveInput(document.elementFromPoint(pt.x, pt.y));
              }
            } catch {}
          }
          if (!el) return { tagged: false, error: `Could not locate file input for ref [${refNum}]` };
          el.setAttribute("data-ag-upload-id", uid);
          return { tagged: true, tagName: el.tagName, type: el.type || "" };
        },
        args: [localRef, params.selector || null, uploadId],
      });
      const tr = tagRes?.[0]?.result;
      if (!tr?.tagged) {
        throw new Error(tr?.error || `Could not locate file input for ref [${params.ref}]`);
      }
    }

    const cssSelector = uploadId ? `[data-ag-upload-id="${uploadId}"]` : params.selector;

    try {
      await withEphemeralCdp(
        tab.id,
        async () => {
          const doc = await sendCdp(tab.id, "DOM.getDocument", { depth: -1, pierce: true });
          const rootNodeId = doc?.root?.nodeId;
          if (!rootNodeId) throw new Error("CDP DOM.getDocument returned no root node");

          let nodeId = 0;
          try {
            const q = await sendCdp(tab.id, "DOM.querySelector", {
              nodeId: rootNodeId,
              selector: cssSelector,
            });
            nodeId = q?.nodeId || 0;
          } catch {}

          if (!nodeId) {
            const search = await sendCdp(tab.id, "DOM.performSearch", {
              query: cssSelector,
              includeUserAgentShadowDOM: true,
            });
            if (search?.resultCount > 0) {
              const found = await sendCdp(tab.id, "DOM.getSearchResults", {
                searchId: search.searchId,
                fromIndex: 0,
                toIndex: 1,
              });
              nodeId = found?.nodeIds?.[0] || 0;
            }
            if (search?.searchId) {
              await sendCdp(tab.id, "DOM.discardSearchResults", { searchId: search.searchId }).catch(() => {});
            }
          }

          if (!nodeId) {
            throw new Error(`Could not find file input matching '${cssSelector}' via CDP`);
          }

          await sendCdp(tab.id, "DOM.setFileInputFiles", {
            nodeId,
            files: params.files,
          });
        },
        { keepDebugger: params.keepDebugger },
      );

      await chrome.scripting
        .executeScript({
          target: { tabId: tab.id, frameIds: [frameId] },
          func: (uid, sel) => {
            if (typeof window.__AG_ENGINE__?.finalizeFileInput === "function") {
              window.__AG_ENGINE__.finalizeFileInput({
                uploadId: uid,
                selector: sel,
                dispatchEvents: true,
              });
              return;
            }
            const el = uid ? document.querySelector(`[data-ag-upload-id="${uid}"]`) : document.querySelector(sel);
            if (!el) return;
            if (uid) el.removeAttribute("data-ag-upload-id");
            el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
            el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
          },
          args: [uploadId, params.selector || null],
        })
        .catch(() => {});

      recordActionStep("upload", params, prevUrl);
      return { tabId: tab.id, frameId, uploaded: true, fileCount: params.files.length, files: params.files };
    } finally {
      if (uploadId) {
        await chrome.scripting
          .executeScript({
            target: { tabId: tab.id, frameIds: [frameId] },
            func: (uid) => {
              if (typeof window.__AG_ENGINE__?.finalizeFileInput === "function") {
                window.__AG_ENGINE__.finalizeFileInput({
                  uploadId: uid,
                  dispatchEvents: false,
                });
                return;
              }
              const el = document.querySelector(`[data-ag-upload-id="${uid}"]`);
              if (el) el.removeAttribute("data-ag-upload-id");
            },
            args: [uploadId],
          })
          .catch(() => {});
      }
    }
  }

  if (action === "dialog") {
    const tab = await resolveTargetTab(params.tabId, { allowRestricted: true });
    const op = params.action || "status";
    const ds = getDialogState(tab.id);

    if (op === "arm") {
      if (params.autoAction && ["accept", "dismiss", "none"].includes(params.autoAction)) {
        ds.autoAction = params.autoAction;
      }
      if (params.bannerFree !== false && !isRestrictedUrl(tab.url)) {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id, frameIds: [0] },
          world: "MAIN",
          func: (autoAction, promptText) => {
            if (!Array.isArray(window.__AG_DIALOGS__)) window.__AG_DIALOGS__ = [];
            window.__AG_DIALOG_CONFIG__ = {
              autoAction: autoAction || "none",
              promptText: promptText !== undefined ? String(promptText) : null,
            };
            if (!window.__AG_ORIG_DIALOGS__) {
              window.__AG_ORIG_DIALOGS__ = {
                alert: window.alert.bind(window),
                confirm: window.confirm.bind(window),
                prompt: window.prompt.bind(window),
              };
              const record = (entry) => {
                window.__AG_DIALOGS__.push({ ...entry, ts: Date.now() });
                if (window.__AG_DIALOGS__.length > 50) window.__AG_DIALOGS__.shift();
              };
              window.alert = (msg = "") => {
                const cfg = window.__AG_DIALOG_CONFIG__ || {};
                record({ type: "alert", message: String(msg), autoAction: cfg.autoAction, returned: undefined });
              };
              window.confirm = (msg = "") => {
                const cfg = window.__AG_DIALOG_CONFIG__ || {};
                const res = cfg.autoAction === "accept";
                record({ type: "confirm", message: String(msg), autoAction: cfg.autoAction, returned: res });
                return res;
              };
              window.prompt = (msg = "", defVal = "") => {
                const cfg = window.__AG_DIALOG_CONFIG__ || {};
                const res =
                  cfg.autoAction === "accept"
                    ? cfg.promptText != null
                      ? cfg.promptText
                      : String(defVal ?? "")
                    : null;
                record({
                  type: "prompt",
                  message: String(msg),
                  defaultPrompt: String(defVal ?? ""),
                  autoAction: cfg.autoAction,
                  returned: res,
                });
                return res;
              };
            }
          },
          args: [ds.autoAction, params.promptText],
        });
        return { tabId: tab.id, armed: true, mode: "banner_free", autoAction: ds.autoAction };
      }

      await sendCdp(tab.id, "Page.enable");
      return { tabId: tab.id, armed: true, mode: "cdp", autoAction: ds.autoAction };
    }

    if (op === "handle") {
      const accept = params.accept !== false;
      if (attachedTabs.has(tab.id)) {
        const cmdParams = { accept };
        if (params.promptText != null) cmdParams.promptText = String(params.promptText);
        await sendCdp(tab.id, "Page.handleJavaScriptDialog", cmdParams);
        ds.activeDialog = null;
        return { tabId: tab.id, handled: true, mode: "cdp", accept, promptText: params.promptText ?? null };
      }

      ds.autoAction = accept ? "accept" : "dismiss";
      if (!isRestrictedUrl(tab.url)) {
        await chrome.scripting
          .executeScript({
            target: { tabId: tab.id, frameIds: [0] },
            world: "MAIN",
            func: (autoAction, promptText) => {
              if (window.__AG_DIALOG_CONFIG__) {
                window.__AG_DIALOG_CONFIG__.autoAction = autoAction;
                if (promptText !== undefined) window.__AG_DIALOG_CONFIG__.promptText = String(promptText);
              }
            },
            args: [ds.autoAction, params.promptText],
          })
          .catch(() => {});
      }
      return {
        tabId: tab.id,
        handled: false,
        cdpAttached: false,
        autoAction: ds.autoAction,
        note: "CDP not attached; updated autoAction. Use dialog(action='arm', bannerFree=false) to intercept native dialogs via CDP.",
      };
    }

    if (op === "status") {
      let interceptedDialogs = [];
      if (!isRestrictedUrl(tab.url)) {
        try {
          const readPromise = chrome.scripting.executeScript({
            target: { tabId: tab.id, frameIds: [0] },
            world: "MAIN",
            func: () => (Array.isArray(window.__AG_DIALOGS__) ? window.__AG_DIALOGS__.slice(-20) : []),
          });
          const raced = await Promise.race([
            readPromise,
            new Promise((r) => setTimeout(() => r(null), 500)),
          ]);
          if (Array.isArray(raced?.[0]?.result)) {
            interceptedDialogs = raced[0].result;
          }
        } catch {}
      }
      return {
        tabId: tab.id,
        autoAction: ds.autoAction,
        activeDialog: ds.activeDialog,
        lastDialog: ds.lastDialog,
        interceptedDialogs,
      };
    }

    throw new Error(`Unknown dialog action: ${op}`);
  }

  if (action === "downloads") {
    const op = params.action || "list";
    if (settings.paused && op !== "list") {
      throw new Error("Automation is PAUSED in the Antigravity Chrome extension panel.");
    }

    if (op === "list") {
      const searchOpts = {
        limit: Math.min(Math.max(Number(params.limit) || 20, 1), 100),
        orderBy: ["-startTime"],
      };
      if (params.query) searchOpts.query = [String(params.query)];
      const items = await chrome.downloads.search(searchOpts);
      return { count: items.length, downloads: items.map(formatDownloadItem) };
    }

    if (op === "cancel") {
      if (params.downloadId == null) {
        throw new Error("downloadId is required for downloads action='cancel'");
      }
      await chrome.downloads.cancel(Number(params.downloadId));
      return { cancelled: true, downloadId: Number(params.downloadId) };
    }

    if (op === "wait") {
      const timeoutMs = Number(params.timeoutMs) || 30000;
      const needle = params.query ? String(params.query).toLowerCase() : "";
      const targetId = params.downloadId != null ? Number(params.downloadId) : null;

      const matchesItem = (d) => {
        if (targetId != null) return d.id === targetId;
        if (!needle) return true;
        return (
          String(d.filename || "").toLowerCase().includes(needle) ||
          String(d.url || "").toLowerCase().includes(needle) ||
          String(d.finalUrl || "").toLowerCase().includes(needle)
        );
      };

      const started = Date.now();
      const watchedIds = new Set();

      const existing = await chrome.downloads.search(
        targetId != null ? { id: targetId } : { state: "in_progress", orderBy: ["-startTime"], limit: 20 },
      );
      for (const item of existing) {
        if (matchesItem(item)) {
          if (item.state === "complete" || item.state === "interrupted") {
            return {
              completed: item.state === "complete",
              download: formatDownloadItem(item),
              elapsedMs: 0,
            };
          }
          watchedIds.add(item.id);
        }
      }

      return new Promise((resolve, reject) => {
        let done = false;
        const cleanup = () => {
          clearTimeout(timer);
          chrome.downloads.onCreated.removeListener(onCreated);
          chrome.downloads.onChanged.removeListener(onChanged);
        };
        const finish = (item) => {
          if (done) return;
          done = true;
          cleanup();
          resolve({
            completed: item.state === "complete",
            download: formatDownloadItem(item),
            elapsedMs: Date.now() - started,
          });
        };

        const onCreated = (item) => {
          if (matchesItem(item)) {
            watchedIds.add(item.id);
            if (item.state === "complete" || item.state === "interrupted") {
              finish(item);
            }
          }
        };

        const onChanged = async (delta) => {
          if (!delta?.state?.current) return;
          if (delta.state.current !== "complete" && delta.state.current !== "interrupted") return;
          if (watchedIds.size > 0 && !watchedIds.has(delta.id) && targetId != null) return;
          try {
            const [item] = await chrome.downloads.search({ id: delta.id });
            if (item && (watchedIds.has(item.id) || matchesItem(item))) {
              finish(item);
            }
          } catch {}
        };

        chrome.downloads.onCreated.addListener(onCreated);
        chrome.downloads.onChanged.addListener(onChanged);

        const timer = setTimeout(() => {
          if (done) return;
          done = true;
          cleanup();
          reject(new Error(`Timed out after ${timeoutMs}ms waiting for download${needle ? ` matching '${params.query}'` : ""}`));
        }, timeoutMs);
      });
    }

    throw new Error(`Unknown downloads action: ${op}`);
  }

  if (action === "fetch") {
    if (!settings.allowEval) {
      throw new Error(
        "JavaScript/Fetch execution is disabled in the Antigravity Chrome extension panel. Enable 'Allow JS Eval' to use browser_fetch.",
      );
    }
    if (!params.url) throw new Error("url is required for fetch");
    const tab = await resolveTargetTab(params.tabId);

    let resolvedUrl = params.url;
    try {
      resolvedUrl = new URL(params.url, tab.url).href;
    } catch {}
    if (isBlockedDomain(resolvedUrl)) {
      throw new Error(`Fetch blocked by Protected Domains list: ${resolvedUrl}`);
    }

    const execRes = await chrome.scripting.executeScript({
      target: { tabId: tab.id, frameIds: [params.frameId ?? 0] },
      world: "MAIN",
      func: async (reqUrl, method, headers, body, responseType) => {
        try {
          const opts = {
            method: (method || "GET").toUpperCase(),
            credentials: "include",
            headers: headers && typeof headers === "object" ? { ...headers } : {},
          };
          if (body !== undefined && body !== null && opts.method !== "GET" && opts.method !== "HEAD") {
            if (typeof body === "string") {
              opts.body = body;
            } else {
              opts.body = JSON.stringify(body);
              const hasCt = Object.keys(opts.headers).some((k) => k.toLowerCase() === "content-type");
              if (!hasCt) opts.headers["Content-Type"] = "application/json";
            }
          }

          const resp = await fetch(reqUrl, opts);
          const contentType = resp.headers.get("content-type") || "";
          const rawText = await resp.text();
          const wantJson =
            responseType === "json" || (responseType !== "text" && contentType.toLowerCase().includes("json"));

          let data;
          if (rawText.length > 30000) {
            data = rawText.slice(0, 30000) + "\n...[truncated]";
          } else if (wantJson) {
            try {
              data = JSON.parse(rawText);
            } catch {
              data = rawText;
            }
          } else {
            data = rawText;
          }

          return {
            ok: true,
            payload: {
              ok: resp.ok,
              status: resp.status,
              statusText: resp.statusText,
              url: resp.url,
              contentType,
              data,
            },
          };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      },
      args: [
        params.url,
        params.method || "GET",
        params.headers || null,
        params.body !== undefined ? params.body : null,
        params.responseType || "auto",
      ],
    });

    const r = execRes?.[0]?.result;
    if (!r) throw new Error("Fetch returned empty result");
    if (!r.ok) throw new Error(r.error || "Fetch failed");
    return { tabId: tab.id, ...r.payload };
  }

  if (action === "webmcp") {
    const tab = await resolveTargetTab(params.tabId);
    const op = params.action || "list";

    if (op === "list") {
      const impTools = await discoverImperativeWebMcp(tab.id);
      let declTools = [];
      try {
        const declRes = await callEngine(tab.id, "discoverDeclarativeWebMcp", {}, 0);
        const list = Array.isArray(declRes) ? declRes : Array.isArray(declRes?.tools) ? declRes.tools : [];
        declTools = list.map((t) => ({ ...t, source: "declarative" }));
      } catch {}

      const seen = new Set();
      const tools = [];
      for (const t of [...impTools, ...declTools]) {
        if (!t?.name || seen.has(t.name)) continue;
        seen.add(t.name);
        tools.push(t);
      }
      return { tabId: tab.id, url: tab.url, count: tools.length, tools };
    }

    if (op === "call") {
      if (!params.name) throw new Error("name is required for webmcp action='call'");
      const imp = await invokeImperativeWebMcp(tab.id, params.name, params.args || {});
      if (imp.found) {
        if (!imp.ok) throw new Error(imp.error || `Imperative WebMCP tool '${params.name}' failed`);
        return { tabId: tab.id, source: "imperative", name: params.name, result: imp.result };
      }

      const declRes = await callEngine(
        tab.id,
        "invokeDeclarativeWebMcp",
        { name: params.name, args: params.args || {} },
        0,
      );
      return { tabId: tab.id, source: "declarative", name: params.name, ...declRes };
    }

    throw new Error(`Unknown webmcp action: ${op}`);
  }

  if (action === "assert_text") {
    const tab = await resolveTargetTab(params.tabId);
    return callEngine(tab.id, "assertText", params, 0);
  }

  if (action === "assert_url") {
    const tab = await resolveTargetTab(params.tabId, { allowRestricted: true });
    const needle = String(params.urlIncludes || params.url || "");
    if (!tab.url || !tab.url.includes(needle)) {
      throw new Error(`URL assertion failed: expected '${tab.url}' to include '${needle}'`);
    }
    return { asserted: true, url: tab.url };
  }

  if (action === "wait") {
    const tab = await resolveTargetTab(params.tabId, {
      allowRestricted: Boolean(params.urlIncludes || params.ms),
    });
    if (params.urlIncludes) {
      const timeoutMs = params.timeoutMs || 10000;
      const started = Date.now();
      while (Date.now() - started < timeoutMs) {
        const cur = await chrome.tabs.get(tab.id);
        if (cur.url && cur.url.includes(params.urlIncludes)) {
          return { tabId: tab.id, waited: true, url: cur.url, elapsedMs: Date.now() - started };
        }
        await new Promise((r) => setTimeout(r, 120));
      }
      throw new Error(`Timed out waiting for URL to include '${params.urlIncludes}'`);
    }
    const res = await callEngine(tab.id, "wait", params, 0);
    return { tabId: tab.id, ...res };
  }

  if (action === "batch") {
    const steps = params.steps || [];
    const results = [];
    const settleMs = params.settleMs ?? 40;
    const smartSettle = params.smartSettle !== false;
    const batchMicroDiff = Boolean(params.microDiff);
    const tab = await resolveTargetTab(params.tabId, { allowRestricted: true });

    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      try {
        const stepParams = {
          ...step,
          tabId: tab.id,
          microDiff: step.microDiff !== undefined ? step.microDiff : batchMicroDiff,
        };
        const stepRes = await handleAction(step.action, stepParams, { clientId });
        results.push({ step: i + 1, action: step.action, ok: true, result: stepRes });
        if (
          i < steps.length - 1 &&
          step.action !== "wait" &&
          step.action !== "assert_text" &&
          step.action !== "assert_url"
        ) {
          if (smartSettle) {
            try {
              const latest = await chrome.tabs.get(tab.id);
              if (!isRestrictedUrl(latest.url)) {
                await callEngine(
                  tab.id,
                  "waitForSettle",
                  { idleMs: Math.max(settleMs, 60), maxMs: Math.max(settleMs * 4, 280) },
                  0,
                );
              } else if (settleMs > 0) {
                await new Promise((r) => setTimeout(r, settleMs));
              }
            } catch {
              if (settleMs > 0) await new Promise((r) => setTimeout(r, settleMs));
            }
          } else if (settleMs > 0) {
            await new Promise((r) => setTimeout(r, settleMs));
          }
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        results.push({ step: i + 1, action: step.action, ok: false, error: errMsg });
        if (params.stopOnError !== false) {
          return { tabId: tab.id, completed: false, stoppedAtStep: i + 1, results };
        }
      }
    }

    const out = { tabId: tab.id, completed: true, results };
    if (params.finalSnapshot !== false) {
      const latest = await chrome.tabs.get(tab.id);
      if (!isRestrictedUrl(latest.url)) {
        out.snapshot = await runSnapshot(
          latest,
          {
            viewportOnly: params.finalSnapshotViewportOnly !== false,
            maxElements: params.finalSnapshotMaxElements ?? 80,
            maxTextChars: 1500,
            diff: Boolean(params.finalSnapshotDiff),
          },
          clientId,
        );
      }
    }
    return out;
  }

  if (action === "screenshot") {
    const tab = await resolveTargetTab(params.tabId, { allowRestricted: true });
    const format = params.format === "png" ? "png" : "jpeg";
    const quality = Math.min(Math.max(Number(params.quality) || 80, 20), 100);
    const annotate = Boolean(params.annotate) && !isRestrictedUrl(tab.url);

    let legend = null;
    const annotatedFrameIds = [];
    try {
      if (annotate) {
        const frameOutputs = await callEngineAllFrames(tab.id, "showAnnotations", (frameId) => ({
          refresh: true,
          refPrefix: frameId === 0 ? "" : `f${frameId}:`,
        }));
        const legendParts = [];
        for (const f of frameOutputs) {
          annotatedFrameIds.push(f.frameId);
          const l = f.data?.legend;
          if (typeof l === "string" && l.trim()) {
            if (f.frameId !== 0) legendParts.push(`--- iframe [f${f.frameId}] ${f.url} ---`);
            legendParts.push(l);
          } else if (Array.isArray(l) && l.length > 0) {
            if (f.frameId !== 0) legendParts.push(`--- iframe [f${f.frameId}] ${f.url} ---`);
            legendParts.push(l.join("\n"));
          }
        }
        legend = legendParts.join("\n");
        await new Promise((r) => setTimeout(r, 40)); // let compositor paint overlay
      }

      if (params.fullPage) {
        const cdpRes = await withEphemeralCdp(
          tab.id,
          () =>
            chrome.debugger.sendCommand({ tabId: tab.id }, "Page.captureScreenshot", {
              format,
              quality: format === "jpeg" ? quality : undefined,
              captureBeyondViewport: true,
            }),
          { keepDebugger: params.keepDebugger },
        );
        return {
          tabId: tab.id,
          url: tab.url,
          title: tab.title,
          mimeType: format === "png" ? "image/png" : "image/jpeg",
          base64: cdpRes.data,
          fullPage: true,
          annotated: annotate,
          legend,
        };
      }

      const useBackgroundCapture =
        !tab.active && (params.background === true || (params.background !== false && settings.noFocusSteal));

      if (useBackgroundCapture) {
        const cdpRes = await withEphemeralCdp(
          tab.id,
          () =>
            chrome.debugger.sendCommand({ tabId: tab.id }, "Page.captureScreenshot", {
              format,
              quality: format === "jpeg" ? quality : undefined,
            }),
          { keepDebugger: params.keepDebugger },
        );
        return {
          tabId: tab.id,
          url: tab.url,
          title: tab.title,
          mimeType: format === "png" ? "image/png" : "image/jpeg",
          base64: cdpRes.data,
          fullPage: false,
          backgroundCaptured: true,
          annotated: annotate,
          legend,
        };
      }

      if (!tab.active) {
        await chrome.tabs.update(tab.id, { active: true });
        await new Promise((r) => setTimeout(r, 80));
      }
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
        format,
        quality: format === "jpeg" ? quality : undefined,
      });
      const base64 = dataUrl.replace(/^data:image\/[a-z]+;base64,/, "");
      return {
        tabId: tab.id,
        url: tab.url,
        title: tab.title,
        mimeType: format === "png" ? "image/png" : "image/jpeg",
        base64,
        fullPage: false,
        annotated: annotate,
        legend,
      };
    } finally {
      if (annotate) {
        const toClear = annotatedFrameIds.length > 0 ? annotatedFrameIds : [0];
        for (const fId of toClear) {
          await callEngine(tab.id, "clearAnnotations", {}, fId).catch(() => {});
        }
      }
    }
  }

  if (action === "eval") {
    if (!settings.allowEval) {
      throw new Error(
        "JavaScript evaluation is disabled in the Antigravity Chrome extension panel. Enable 'Allow JS Eval' to use browser_eval.",
      );
    }
    const tab = await resolveTargetTab(params.tabId);
    const res = await withEphemeralCdp(
      tab.id,
      () =>
        sendCdp(tab.id, "Runtime.evaluate", {
          expression: params.expression,
          returnByValue: true,
          awaitPromise: true,
        }),
      { keepDebugger: params.keepDebugger },
    );
    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text ||
          "Evaluation exception",
      );
    }
    return { tabId: tab.id, trusted: true, value: res.result?.value };
  }

  if (action === "storage") {
    const tab = await resolveTargetTab(params.tabId);
    const out = await callEngine(tab.id, "readStorage", params, 0);
    if (params.includeCookies !== false && tab.url) {
      const cookies = await chrome.cookies.getAll({ url: tab.url });
      out.cookies = cookies.map((c) => ({
        name: c.name,
        domain: c.domain,
        path: c.path,
        httpOnly: c.httpOnly,
        secure: c.secure,
        sameSite: c.sameSite,
        valuePreview: c.value.length > 60 ? c.value.slice(0, 60) + "…" : c.value,
      }));
    }
    return { tabId: tab.id, url: tab.url, ...out };
  }

  if (action === "console") {
    const tab = await resolveTargetTab(params.tabId);
    const op = params.action || "read";
    if (op === "start") {
      await sendCdp(tab.id, "Runtime.enable");
      if (!consoleBuffers.has(tab.id)) consoleBuffers.set(tab.id, []);
      return { tabId: tab.id, consoleCapture: "started" };
    }
    if (op === "clear") {
      consoleBuffers.set(tab.id, []);
      return { tabId: tab.id, cleared: true };
    }
    if (!attachedTabs.has(tab.id)) await sendCdp(tab.id, "Runtime.enable");
    else touchCdpActivity(tab.id);
    const buf = consoleBuffers.get(tab.id) || [];
    return { tabId: tab.id, count: buf.length, messages: buf.slice(-(params.limit || 50)) };
  }

  if (action === "network") {
    const tab = await resolveTargetTab(params.tabId);
    const op = params.action || "list";
    if (op === "start") {
      await sendCdp(tab.id, "Network.enable");
      if (!networkBuffers.has(tab.id)) networkBuffers.set(tab.id, new Map());
      return { tabId: tab.id, networkCapture: "started" };
    }
    if (op === "clear") {
      networkBuffers.set(tab.id, new Map());
      return { tabId: tab.id, cleared: true };
    }
    if (op === "body") {
      if (!params.requestId) throw new Error("requestId is required for network action='body'");
      const bodyRes = await sendCdp(tab.id, "Network.getResponseBody", {
        requestId: params.requestId,
      });
      const txt = bodyRes.body || "";
      return {
        tabId: tab.id,
        requestId: params.requestId,
        base64Encoded: Boolean(bodyRes.base64Encoded),
        body: txt.length > 25000 ? txt.slice(0, 25000) + "\n...[truncated]" : txt,
      };
    }
    if (op === "discover") {
      if (!attachedTabs.has(tab.id)) await sendCdp(tab.id, "Network.enable");
      else touchCdpActivity(tab.id);
      const map = networkBuffers.get(tab.id) || new Map();
      const urlFilter = params.urlFilter ? String(params.urlFilter).toLowerCase() : "";
      const grouped = new Map();

      for (const r of map.values()) {
        if (!r.url) continue;
        if (urlFilter && !r.url.toLowerCase().includes(urlFilter)) continue;
        const mime = String(r.mimeType || "").toLowerCase();
        const isApi =
          r.type === "XHR" ||
          r.type === "Fetch" ||
          mime.includes("json") ||
          mime.includes("graphql") ||
          r.url.toLowerCase().includes("/graphql");
        if (!isApi) continue;

        let origin = "";
        let pathname = r.url;
        try {
          const u = new URL(r.url);
          origin = u.origin;
          pathname = u.pathname;
        } catch {}

        const method = String(r.method || "GET").toUpperCase();
        const dedupeKey = `${method} ${origin}${pathname}`;
        const existing = grouped.get(dedupeKey);
        if (existing) {
          existing.count += 1;
          if (r.status != null) existing.status = r.status;
          if (r.mimeType) existing.mimeType = r.mimeType;
        } else {
          grouped.set(dedupeKey, {
            method,
            origin,
            pathname,
            sampleUrl: r.url,
            status: r.status ?? null,
            mimeType: r.mimeType || null,
            count: 1,
          });
        }
      }

      const endpoints = Array.from(grouped.values()).sort((a, b) => b.count - a.count);
      const limit = Math.min(Math.max(Number(params.limit) || 50, 1), 200);
      return { tabId: tab.id, count: endpoints.length, endpoints: endpoints.slice(0, limit) };
    }

    if (!attachedTabs.has(tab.id)) await sendCdp(tab.id, "Network.enable");
    else touchCdpActivity(tab.id);
    const map = networkBuffers.get(tab.id) || new Map();
    let list = Array.from(map.values());
    if (params.urlFilter) {
      const f = params.urlFilter.toLowerCase();
      list = list.filter((r) => (r.url || "").toLowerCase().includes(f));
    }
    return { tabId: tab.id, count: list.length, requests: list.slice(-(params.limit || 50)) };
  }

  if (action === "cdp") {
    const op = params.action || "send";
    if (op === "detach_all") {
      const detached = await detachAllCdp();
      return { detachedTabs: detached };
    }
    if (op === "detach") {
      const tab = await resolveTargetTab(params.tabId, { allowRestricted: true });
      const detached = await detachCdp(tab.id);
      return { tabId: tab.id, detached };
    }
    if (!params.method) throw new Error("CDP method is required when action='send'");
    const tab = await resolveTargetTab(params.tabId);
    const res = await sendCdp(tab.id, params.method, params.params || {});
    return { tabId: tab.id, method: params.method, result: res };
  }

  throw new Error(`Unknown action: ${action}`);
}

// ---------------- Popup & Side Panel IPC ----------------

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    if (msg.type === "ag_get_state") {
      sendResponse({ ok: true, state: getPublicState(), token: settings.token });
      return;
    }
    if (msg.type === "ag_update_settings") {
      const reconnectNeeded =
        (msg.patch.wsUrl && msg.patch.wsUrl !== settings.wsUrl) ||
        (msg.patch.token && msg.patch.token !== settings.token);
      await saveSettings(msg.patch);
      if (reconnectNeeded) connectWs(true);
      sendResponse({ ok: true, state: getPublicState() });
      return;
    }
    if (msg.type === "ag_pair") {
      try {
        const wsUrl = String(msg.wsUrl || settings.wsUrl || DEFAULT_SETTINGS.wsUrl).trim();
        const code = String(msg.code || "").trim();
        if (!code) {
          sendResponse({ ok: false, error: "Enter the 6-digit pairing code." });
          return;
        }
        const httpBase = wsUrl.replace(/^wss:/i, "https:").replace(/^ws:/i, "http:").replace(/\/+$/, "");
        const resp = await fetch(`${httpBase}/pair/exchange`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code }),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data?.ok || !data?.token) {
          sendResponse({ ok: false, error: data?.error || `Pairing failed (HTTP ${resp.status})` });
          return;
        }
        await saveSettings({ wsUrl: data.wsUrl || wsUrl, token: data.token });
        connectWs(true);
        sendResponse({ ok: true, token: data.token, state: getPublicState() });
      } catch (err) {
        sendResponse({
          ok: false,
          error:
            err instanceof Error
              ? `${err.message}. Make sure the local Hub is running (npx antigravity-chrome-connector pair).`
              : String(err),
        });
      }
      return;
    }
    if (msg.type === "ag_reconnect") {
      connectWs(true);
      sendResponse({ ok: true, state: getPublicState() });
      return;
    }
    if (msg.type === "ag_detach_all_cdp") {
      await detachAllCdp();
      sendResponse({ ok: true, state: getPublicState() });
      return;
    }
    if (msg.type === "ag_clear_log") {
      actionLog.length = 0;
      broadcastPanelUpdate();
      sendResponse({ ok: true, state: getPublicState() });
      return;
    }
    if (msg.type === "ag_confirm_decision") {
      const entry = pendingConfirmations.get(msg.id);
      if (entry) {
        entry.resolve(Boolean(msg.approved));
      }
      sendResponse({ ok: true, resolved: Boolean(entry), state: getPublicState() });
      return;
    }
    if (msg.type === "ag_toggle_recording") {
      recordingActive = typeof msg.active === "boolean" ? msg.active : !recordingActive;
      broadcastPanelUpdate();
      sendResponse({
        ok: true,
        recording: recordingActive,
        recordedStepCount: recordedSteps.length,
        state: getPublicState(),
      });
      return;
    }
    if (msg.type === "ag_get_recorded_steps") {
      sendResponse({
        ok: true,
        recording: recordingActive,
        steps: recordedSteps.slice(),
        state: getPublicState(),
      });
      return;
    }
    if (msg.type === "ag_clear_recorded_steps") {
      recordedSteps.length = 0;
      broadcastPanelUpdate();
      sendResponse({ ok: true, state: getPublicState() });
      return;
    }
    sendResponse({ ok: false, error: "Unknown panel message" });
  })();
  return true;
});

// ---------------- Lifecycle & Watchdog ----------------

chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      connectWs();
    }
    const now = Date.now();
    for (const tabId of Array.from(attachedTabs)) {
      const last = cdpLastActivity.get(tabId) || 0;
      if (now - last >= CDP_IDLE_TIMEOUT_MS) {
        detachCdp(tabId).catch(() => {});
      }
    }
  }
});

chrome.runtime.onInstalled.addListener(async () => {
  await loadSettings();
  connectWs(true);
});

chrome.runtime.onStartup.addListener(async () => {
  await loadSettings();
  connectWs(true);
});

loadSettings().then(() => connectWs());
