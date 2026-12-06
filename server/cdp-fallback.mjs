import WebSocket from "ws";
import { DEFAULT_CDP_PORT } from "./config.mjs";

export async function probeDirectCdp(port = DEFAULT_CDP_PORT, timeoutMs = 250) {
  const targetPort = Number(port) || DEFAULT_CDP_PORT;
  try {
    const verRes = await fetch(`http://127.0.0.1:${targetPort}/json/version`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!verRes.ok) {
      return { available: false, port: targetPort };
    }
    const verData = await verRes.json();

    let targetCount = 0;
    try {
      const listRes = await fetch(`http://127.0.0.1:${targetPort}/json/list`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (listRes.ok) {
        const list = await listRes.json();
        if (Array.isArray(list)) {
          targetCount = list.filter((t) => t && t.type === "page").length;
        }
      }
    } catch {
      targetCount = 0;
    }

    return {
      available: true,
      port: targetPort,
      browser: verData?.Browser || verData?.browser || "Chrome",
      targetCount,
    };
  } catch {
    return { available: false, port: targetPort };
  }
}

export async function findCdpTarget({
  url,
  title,
  targetId,
  port = DEFAULT_CDP_PORT,
  timeoutMs = 1500,
} = {}) {
  const targetPort = Number(port) || DEFAULT_CDP_PORT;
  const res = await fetch(`http://127.0.0.1:${targetPort}/json/list`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`Direct CDP /json/list returned HTTP ${res.status} on port ${targetPort}`);
  }
  const list = await res.json();
  const pages = Array.isArray(list)
    ? list.filter((t) => t && t.type === "page" && typeof t.webSocketDebuggerUrl === "string")
    : [];

  if (pages.length === 0) return null;

  if (targetId) {
    const exactId = pages.find((t) => t.id === targetId);
    if (exactId) return exactId;
  }

  if (url) {
    const exactUrl = pages.find((t) => t.url === url);
    if (exactUrl) return exactUrl;
    const subUrl = pages.find((t) => typeof t.url === "string" && t.url.includes(url));
    if (subUrl) return subUrl;
  }

  if (title) {
    const exactTitle = pages.find((t) => t.title === title);
    if (exactTitle) return exactTitle;
    const needle = title.toLowerCase();
    const subTitle = pages.find(
      (t) => typeof t.title === "string" && t.title.toLowerCase().includes(needle),
    );
    if (subTitle) return subTitle;
  }

  if (targetId || url || title) {
    return null;
  }

  const webPage = pages.find(
    (t) =>
      typeof t.url === "string" &&
      !t.url.startsWith("devtools://") &&
      !t.url.startsWith("chrome-extension://"),
  );
  return webPage || pages[0];
}

export async function sendDirectCdpCommand({
  targetId,
  url,
  title,
  method,
  params = {},
  port = DEFAULT_CDP_PORT,
  timeoutMs = 15000,
} = {}) {
  if (typeof method !== "string" || !method.trim()) {
    throw new Error("Direct CDP command requires a non-empty 'method'");
  }
  const targetPort = Number(port) || DEFAULT_CDP_PORT;
  const target = await findCdpTarget({ targetId, url, title, port: targetPort });
  if (!target || !target.webSocketDebuggerUrl) {
    throw new Error(`No matching Direct-CDP page target found on 127.0.0.1:${targetPort}`);
  }

  return new Promise((resolve, reject) => {
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    let settled = false;
    const cmdId = 1;

    const cleanup = () => {
      clearTimeout(timer);
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close();
        }
      } catch {}
    };

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(value);
    };

    const timer = setTimeout(() => {
      try {
        ws.terminate();
      } catch {}
      finish(new Error(`Direct CDP command '${method}' timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    ws.once("open", () => {
      ws.send(JSON.stringify({ id: cmdId, method, params }));
    });

    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString("utf8"));
      } catch {
        return;
      }
      if (msg.id !== cmdId) return;
      if (msg.error) {
        finish(new Error(msg.error.message || JSON.stringify(msg.error)));
      } else {
        finish(null, msg.result ?? {});
      }
    });

    ws.once("error", (err) => {
      finish(err instanceof Error ? err : new Error(String(err)));
    });

    ws.once("close", () => {
      if (!settled) {
        finish(new Error(`Direct CDP WebSocket closed before '${method}' completed`));
      }
    });
  });
}

export async function captureTabViaDirectCdp({
  url,
  title,
  targetId,
  format = "jpeg",
  quality = 80,
  fullPage = false,
  port = DEFAULT_CDP_PORT,
} = {}) {
  const targetPort = Number(port) || DEFAULT_CDP_PORT;
  const target = await findCdpTarget({ url, title, targetId, port: targetPort });
  if (!target) {
    throw new Error(`No matching Direct-CDP page target found on 127.0.0.1:${targetPort}`);
  }

  const fmt = format === "png" ? "png" : "jpeg";
  const cdpParams = {
    format: fmt,
    fromSurface: true,
    captureBeyondViewport: Boolean(fullPage),
    ...(fmt === "jpeg" ? { quality: Math.min(Math.max(Number(quality) || 80, 20), 100) } : {}),
  };

  const shot = await sendDirectCdpCommand({
    targetId: target.id,
    method: "Page.captureScreenshot",
    params: cdpParams,
    port: targetPort,
    timeoutMs: 20000,
  });

  if (!shot || typeof shot.data !== "string") {
    throw new Error("Direct CDP Page.captureScreenshot returned empty image data");
  }

  return {
    base64: shot.data,
    mimeType: fmt === "png" ? "image/png" : "image/jpeg",
    url: target.url,
    title: target.title,
    targetId: target.id,
    transport: "direct_cdp",
    port: targetPort,
  };
}
