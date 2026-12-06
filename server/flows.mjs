import fs from "node:fs";
import path from "node:path";
import { FLOWS_DIR, TRACES_DIR } from "./config.mjs";

const VALID_KINDS = new Set(["batch", "fetch", "webmcp"]);

function getFlowsDir() {
  return process.env.AG_CHROME_FLOWS_DIR || FLOWS_DIR;
}

function getTracesDir() {
  return process.env.AG_CHROME_TRACES_DIR || TRACES_DIR;
}

function todayTraceFilePath() {
  const dateStr = new Date().toISOString().slice(0, 10);
  return path.join(getTracesDir(), `trace-${dateStr}.jsonl`);
}

export function slugifyFlowName(name) {
  if (typeof name !== "string") return "";
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

export function saveFlow({
  name,
  description = "",
  domain = "",
  kind,
  steps,
  request,
  webmcp,
  paramsSchema,
} = {}) {
  if (typeof name !== "string" || !name.trim()) {
    throw new Error("Flow 'name' must be a non-empty string");
  }
  const slug = slugifyFlowName(name);
  if (!slug) {
    throw new Error("Flow 'name' must contain at least one alphanumeric character");
  }
  if (!VALID_KINDS.has(kind)) {
    throw new Error(`Invalid flow kind '${kind}'. Expected one of: batch, fetch, webmcp`);
  }
  if (steps !== undefined && !Array.isArray(steps)) {
    throw new Error("Flow 'steps' must be an array");
  }
  if (request !== undefined && (request === null || typeof request !== "object" || Array.isArray(request))) {
    throw new Error("Flow 'request' must be an object");
  }
  if (webmcp !== undefined && (webmcp === null || typeof webmcp !== "object" || Array.isArray(webmcp))) {
    throw new Error("Flow 'webmcp' must be an object");
  }

  const flowsDir = getFlowsDir();
  fs.mkdirSync(flowsDir, { recursive: true });
  const filePath = path.join(flowsDir, `${slug}.json`);

  let existingCreatedAt = null;
  if (fs.existsSync(filePath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (prev && typeof prev.createdAt === "string") {
        existingCreatedAt = prev.createdAt;
      }
    } catch {
      existingCreatedAt = null;
    }
  }

  const now = new Date().toISOString();
  const flow = {
    version: 1,
    name: name.trim(),
    slug,
    description: typeof description === "string" ? description : "",
    domain: typeof domain === "string" ? domain : "",
    kind,
    ...(steps !== undefined ? { steps } : kind === "batch" ? { steps: [] } : {}),
    ...(request !== undefined ? { request } : {}),
    ...(webmcp !== undefined ? { webmcp } : {}),
    ...(paramsSchema !== undefined ? { paramsSchema } : {}),
    createdAt: existingCreatedAt || now,
    updatedAt: now,
  };

  fs.writeFileSync(filePath, JSON.stringify(flow, null, 2) + "\n", "utf8");
  return flow;
}

export function listFlows({ domain } = {}) {
  const flowsDir = getFlowsDir();
  if (!fs.existsSync(flowsDir)) return [];

  const domainFilter = typeof domain === "string" && domain.trim()
    ? domain.trim().toLowerCase()
    : null;

  let files;
  try {
    files = fs.readdirSync(flowsDir).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }

  const summaries = [];
  for (const file of files) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(flowsDir, file), "utf8"));
      if (!parsed || typeof parsed !== "object") continue;
      const flowDomain = typeof parsed.domain === "string" ? parsed.domain : "";
      if (domainFilter && !flowDomain.toLowerCase().includes(domainFilter)) {
        continue;
      }
      summaries.push({
        name: parsed.name || file.replace(/\.json$/, ""),
        slug: parsed.slug || file.replace(/\.json$/, ""),
        description: parsed.description || "",
        domain: flowDomain,
        kind: parsed.kind || "batch",
        stepCount: Array.isArray(parsed.steps) ? parsed.steps.length : 0,
        updatedAt: parsed.updatedAt || parsed.createdAt || null,
      });
    } catch {
      // Skip malformed JSON files
    }
  }

  summaries.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
  return summaries;
}

export function getFlow(name) {
  const slug = slugifyFlowName(name);
  if (!slug) return null;
  const filePath = path.join(getFlowsDir(), `${slug}.json`);
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

export function deleteFlow(name) {
  const slug = slugifyFlowName(name);
  if (!slug) {
    return { deleted: false, name };
  }
  const filePath = path.join(getFlowsDir(), `${slug}.json`);
  if (!fs.existsSync(filePath)) {
    return { deleted: false, name };
  }
  try {
    fs.unlinkSync(filePath);
    return { deleted: true, name };
  } catch {
    return { deleted: false, name };
  }
}

function resolveVar(vars, key) {
  if (!vars || typeof vars !== "object") {
    return { found: false, value: undefined };
  }
  if (Object.prototype.hasOwnProperty.call(vars, key)) {
    return { found: true, value: vars[key] };
  }
  if (key.includes(".")) {
    let cur = vars;
    for (const part of key.split(".")) {
      if (cur != null && typeof cur === "object" && Object.prototype.hasOwnProperty.call(cur, part)) {
        cur = cur[part];
      } else {
        return { found: false, value: undefined };
      }
    }
    return { found: true, value: cur };
  }
  return { found: false, value: undefined };
}

export function interpolateParams(value, vars = {}, options = {}) {
  const strict = typeof options === "boolean" ? options : Boolean(options?.strict);

  if (typeof value === "string") {
    return value.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (match, key) => {
      const { found, value: resolved } = resolveVar(vars, key);
      if (!found || resolved === undefined) {
        if (strict) {
          throw new Error(`Missing required flow parameter: '${key}'`);
        }
        return match;
      }
      if (resolved === null) return "null";
      if (typeof resolved === "object") return JSON.stringify(resolved);
      return String(resolved);
    });
  }

  if (Array.isArray(value)) {
    return value.map((item) => interpolateParams(item, vars, options));
  }

  if (value !== null && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = interpolateParams(v, vars, options);
    }
    return out;
  }

  return value;
}

export function appendTrace(entry) {
  try {
    const tracesDir = getTracesDir();
    fs.mkdirSync(tracesDir, { recursive: true });
    const record = {
      ts: entry?.ts || new Date().toISOString(),
      clientId: entry?.clientId ?? null,
      action: entry?.action ?? null,
      ok: Boolean(entry?.ok),
      latencyMs: typeof entry?.latencyMs === "number" ? entry.latencyMs : null,
      ...(entry?.detail !== undefined ? { detail: entry.detail } : {}),
      ...(entry?.error ? { error: String(entry.error) } : {}),
    };
    fs.appendFileSync(todayTraceFilePath(), JSON.stringify(record) + "\n", "utf8");
  } catch {
    // Tracing must never break tool execution
  }
}

export function readRecentTraces(limit = 50) {
  const maxEntries = Math.min(Math.max(Number(limit) || 50, 1), 1000);
  const filePath = todayTraceFilePath();
  if (!fs.existsSync(filePath)) return [];
  try {
    const lines = fs
      .readFileSync(filePath, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0);
    const slice = lines.slice(-maxEntries);
    const parsed = [];
    for (const line of slice) {
      try {
        parsed.push(JSON.parse(line));
      } catch {
        // Skip malformed line
      }
    }
    return parsed;
  } catch {
    return [];
  }
}
