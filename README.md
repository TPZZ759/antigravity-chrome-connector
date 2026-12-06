<p align="center">
  <img src="assets/hero-banner.jpg" alt="Antigravity Chrome Connector v3.0 — 27-Tool AI Browser Bridge" width="100%" />
</p>

<p align="center">
  <a href="https://github.com/TPZZ759/antigravity-chrome-connector/releases"><img src="https://img.shields.io/badge/version-3.0.0-6366f1?style=for-the-badge" alt="Version 3.0.0" /></a>
  <img src="https://img.shields.io/badge/MCP_Tools-27-10b981?style=for-the-badge" alt="27 MCP Tools" />
  <img src="https://img.shields.io/badge/Chrome_%26_Brave-MV3-7c3aed?style=for-the-badge" alt="Chrome and Brave MV3" />
  <img src="https://img.shields.io/badge/WebMCP-Ready-0891b2?style=for-the-badge" alt="WebMCP Ready" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-475569?style=for-the-badge" alt="MIT License" /></a>
</p>

# Antigravity Chrome Connector `v3.0.0`

**An ultra-fast, banner-free Manifest V3 Chrome & Brave extension + shared localhost Hub + 27-tool MCP server built to give AI agents real-browser superpowers** — designed for **Google Antigravity**, **Claude Code**, and **Cursor**.

Instead of spinning up logged-out headless browsers or burning tens of thousands of tokens on raw HTML and pixel loops, **Antigravity Chrome Connector v3.0** plugs directly into your real logged-in Chrome or Brave session at **~1 ms local bridge latency** — with **Closed Shadow DOM piercing**, **self-healing semantic refs**, **native WebMCP support**, **replayable flows**, **Set-of-Marks v2 visual overlays**, **zero-focus-steal background captures**, and a built-in **Prompt-Injection Firewall + Human-in-the-Loop Approval Gate**.

---

## Visual Tour

### Set-of-Marks v2 Live Overlay (`browser_screenshot(annotate=true)`)
Role color-coded, collision-free `[ref]` pills rendered directly over live interactive controls (buttons in **indigo**, links in **cyan**, inputs in **emerald**, selects/checkboxes in **amber**) — across both the main frame and accessible `<iframe>`s — and cleaned up immediately after capture.

<p align="center">
  <img src="assets/som-v2-demo.png" alt="Set-of-Marks v2 Live Overlay Demo" width="100%" />
</p>

### Live Extension Control Panel (Popup & Side Panel)
Real-time control over every connected AI session: **1-click Pause kill switch**, **Macro Flow Recorder**, live **Shield** prompt-injection counter, inline **Approve / Deny** confirmation gate for high-risk actions, **Tab Control Scope**, **Protected Domains**, and millisecond-stamped **Live Activity** logs.

<p align="center">
  <img src="assets/control-panel.png" alt="Antigravity Chrome Connector v3.0 Control Panel" width="380" />
</p>

---

## What It Can Do

### 1. See & Understand Modern Web Apps (Without Token Bloat)
- **Closed Shadow DOM + Cross-Frame Iframes:** Uses Chromium's privileged `chrome.dom.openOrClosedShadowRoot()` API to pierce `mode: "closed"` Web Components and indexes subframes as `[f<frameId>:<ref>]` — zero `chrome.debugger` banner required.
- **Zero-Cost Self-Healing Refs:** Every `[ref]` stores a semantic fingerprint (`role`, `label`, `testId`, `id`, `name`, `placeholder`, container context). If React, Vue, or Lit remounts a component between turns, actions automatically self-heal in `<3 ms` instead of failing with stale-element errors.
- **Container-Scoped Context & Rich ARIA States:** Automatically disambiguates duplicate buttons (e.g., `[ctx: "edge-gateway-v3"] [10] button "Restart"`) and surfaces `required`, `readonly`, `invalid`, `busy`, `pressed`, `current`, `covered`, and `file-input` states.
- **Clean Markdown Reader (`browser_read_page(mode="markdown")`):** Readability-style main-content extraction converts articles, docs, code blocks, links, and tables into crisp Markdown — cutting reading tokens by **60–80%** compared to raw text dumps.
- **Accessibility Tree Mode (`mode="axtree"`) + Auto Micro-Diffs:** Switch `browser_snapshot` to `mode="axtree"` for Canvas apps, Google Docs, or virtualized UIs, and enable **Auto Micro-Diff** to return tiny `+added`/`-removed` DOM deltas inside mutating actions without burning an extra turn.

### 2. Act Deterministically — From Native WebMCP to Replayable Flows
- **WebMCP-First Discovery & Invocation (`browser_webmcp`):** Automatically detects sites exposing native WebMCP tools (`navigator.modelContext` / `document.modelContext` or declarative HTML `<form toolname="...">`) during snapshots and invokes them directly with typed JSON arguments.
- **"Browse Once, Replay Forever" (`browser_flow` & `browser_fetch`):** Record clicks directly from the extension (**Record Flow**) or save multi-step `browser_batch` workflows and discovered JSON/GraphQL endpoints (`browser_network(action="discover")`) into reusable local flows with `{{param}}` interpolation. Execute authenticated same-origin API requests directly inside the tab via `browser_fetch` in `<20 ms`.
- **Single-Round-Trip Batching (`browser_batch`):** Chain up to **30 steps** (`type`, `click`, `hover`, `drag`, `select`, `press_key`, `scroll`, `wait`, `navigate`, `assert_text`, `assert_url`) with smart mutation-driven settle and a compact final snapshot in one MCP call.
- **Complete Browser Primitives:** First-class file uploads (`browser_upload`), native JS `alert`/`confirm`/`prompt` handling (`browser_dialog`), download tracking (`browser_downloads`), coordinate `x`/`y` targeting for `<canvas>`/WebGL/charts, and fuzzy tab search + tab-group management (`browser_tabs(action="search"|"groups")`).

### 3. Work Quietly in the Background — Zero Annoyance
- **Zero-Focus-Steal Background Mode:** Capture inactive tabs (`browser_screenshot(background=true)`) and run multi-agent tasks in the dedicated purple **Antigravity** tab group without yanking your active window or interrupting what you're doing.
- **Ephemeral CDP Auto-Detach + 30s Idle Timer:** Standard browsing never attaches `chrome.debugger`. One-shot `trusted: true` actions (`click`, `type`, `hover`, `drag`, `eval`, `upload`, `fullPage` screenshots) detach immediately in `finally`, while `console`/`network`/`cdp` sessions auto-detach after 30s of inactivity.
- **Per-Agent Session Isolation + Direct-CDP Fallback:** Multiple concurrent Antigravity chats share `127.0.0.1:18792` with isolated `clientId` snapshot diff baselines, advisory tab leases, JSONL action traces, and optional Direct-CDP fallback (`127.0.0.1:9222`) when available.

### 4. Built-In Security & Prompt-Injection Defense
- **Prompt-Injection Firewall:** Deterministically strips invisible Unicode tag/bidi/zero-width characters, drops micro-font/offscreen/same-color camouflaged DOM text, flags suspicious imperative payloads and bloated `aria-label`s with `_securityWarning` spotlighting metadata, and tracks blocked threats in the live **Shield** badge.
- **Human-in-the-Loop Confirmation Gate:** Toggle **Confirm High-Risk Actions** to automatically pause before checkout/payment buttons, account deletions, or password/credit-card fills and surface a 1-click **Approve / Deny** alert right in the extension UI.
- **Hard Guardrails:** Loopback-only binding (`127.0.0.1`), timing-safe 256-bit shared token, anti-CSWSH `Origin` rejection (`HTTP 403`), **Protected Domains** denylist, **Tab Control Scope** (`All Tabs` / `Group Only` / `Active Tab`), and instant **Pause** kill switch.

---

## Comparison

| Capability | Standard CDP MCP | Typical Browser Extension MCP | **Antigravity Chrome Connector v3.0** |
| :--- | :---: | :---: | :---: |
| Uses your real logged-in Chrome / Brave profile | Requires remote debug flag | Yes | **Yes (zero flags required)** |
| Banner-free normal browsing & ephemeral CDP | No (always shows banner) | Partial | **Yes (ephemeral auto-detach + 30s idle)** |
| Closed Shadow DOM + iframes + AXTree mode | Partial | Open Shadow only | **Yes (Closed Shadow + `[f<id>:<ref>]` + AXTree)** |
| Self-healing refs across SPA remounts | No | No | **Yes (`<3 ms` semantic fingerprint healing)** |
| Clean Markdown reading + Auto Micro-Diffs | No | No | **Yes (60–90% fewer tokens)** |
| WebMCP discovery & direct tool calls | No | No | **Yes (`browser_webmcp`)** |
| Replayable Flows + Same-Origin API Fetch | No | No | **Yes (`browser_flow` + `browser_fetch` + Record UI)** |
| Zero-focus-steal screenshots + SoM v2 | Partial | No | **Yes (`background=true`, cross-frame `annotate=true`)** |
| Prompt-Injection Firewall + HITL Approval Gate | No | No | **Yes (Firewall + Approve/Deny UI)** |
| Multi-agent session isolation + Direct-CDP fallback | No (port lock) | Limited | **Yes (per-client Hub + optional `9222` fallback)** |

---

## Architecture

```mermaid
flowchart LR
    AG1["Antigravity Session 1\n(MCP stdio · 27 tools)"] --> HUB
    AG2["Antigravity Session 2\n(MCP stdio · 27 tools)"] --> HUB
    HUB["Localhost WS Hub\n127.0.0.1:18792\n(256-bit token + Origin guard\nper-client isolation)"] <--> EXT["Chrome/Brave MV3 Worker\n(background.js · HITL Gate)"]
    HUB <--> STORE["Flows & Traces Store\n(~/.antigravity-chrome/)"]
    HUB -.->|"Optional useDirectCdp"| DCDP["Direct-CDP Fallback\n(127.0.0.1:9222)"]
    EXT -->|"Banner-free fast path"| ENG["On-Demand Content Engine\n(Closed Shadow + iframes + Self-Heal\nSoM v2 + WebMCP + Injection Firewall)"]
    EXT -->|"Ephemeral CDP (30s idle)"| CDP["chrome.debugger\n(AXTree, upload, trusted input,\nconsole, network, background capture)"]
    EXT <--> UI["Popup & Side Panel UI\n(Approvals, Record Flow, Shield,\nPause, Scope, Domains, Live Log)"]
```

---

## 60-Second Quickstart (Chrome & Brave)

```bash
git clone https://github.com/TPZZ759/antigravity-chrome-connector.git
cd antigravity-chrome-connector
npm install
npm run setup
```

`npm run setup` automatically:
1. Generates a unique 256-bit auth token in `~/.antigravity-chrome/config.json` and writes the gitignored `extension/bridge.config.json`.
2. Generates the extension icons (`16`/`32`/`48`/`128` px).
3. Registers `antigravity-chrome` in Antigravity's `~/.gemini/config/mcp_config.json` (pass `--client claude` or `--client cursor` for Claude Code / Cursor).
4. Installs the companion Antigravity skill to `~/.gemini/config/skills/antigravity-chrome/SKILL.md`.

Then load the extension once in **Chrome** (`chrome://extensions`) or **Brave** (`brave://extensions`):
1. Enable **Developer mode** (top right).
2. Click **Load unpacked** and select the `extension/` folder inside this repo.
3. Pin **Antigravity Chrome Connector** to your toolbar and refresh MCP servers in your AI client — the badge turns green **`ON`** automatically.

> **Chrome / Brave Pro Tip (Hide the Debugger Infobar Permanently):**
> Standard actions never attach `chrome.debugger`, and ephemeral CDP auto-detaches immediately. If you also want the browser's `"started debugging this browser"` infobar suppressed even during long `console`/`network` captures, add this flag to your Chrome or Brave shortcut:
> ```bash
> --silent-debugger-extension-api
> ```
> To also enable optional Direct-CDP fallback (`useDirectCdp=true`), include `--remote-debugging-port=9222`.

---

## MCP Tool Catalog (27 Tools)

| Category | Tools |
| :--- | :--- |
| **Session & Tabs (3)** | `browser_status`, `browser_tabs` (`list`, `open`, `close`, `focus`, `reload`, `group`, `search`, `groups`), `browser_navigate` |
| **Reading, Discovery & Visuals (4)** | `browser_snapshot` (`diff`, `mode="axtree"`, `includeFrames`, `viewportOnly`, Closed Shadow DOM, self-healing refs, WebMCP detection), `browser_find` (`query`, `role`, `container`, `selector`), `browser_read_page` (`markdown`/`text`/`links`/`tables`/`forms`/`html`), `browser_screenshot` (`background=true`, `annotate=true` SoM v2, `fullPage`, `useDirectCdp`) |
| **Interaction & Batching (9)** | `browser_click` (`ref` or `x`/`y`, `trusted`, `microDiff`), `browser_hover` (`ref` or `x`/`y`), `browser_drag` (refs or coordinates), `browser_type` (`trusted`, `microDiff`), `browser_select` (native `<select>` + ARIA combobox), `browser_press_key`, `browser_scroll` (`ref` or `x`/`y`), `browser_wait`, `browser_batch` (up to 30 steps + smart settle + assertions) |
| **Browser Primitives (3)** | `browser_upload` (native `<input type="file">`), `browser_dialog` (`arm`/`handle`/`status`), `browser_downloads` (`list`/`wait`/`cancel`) |
| **WebMCP, Flows & APIs (3)** | `browser_webmcp` (`list`, `call`), `browser_flow` (`save`, `list`, `get`, `run`, `delete`, `from_recording`, `traces`), `browser_fetch` (authenticated same-origin API requests) |
| **Inspection & Ephemeral CDP (5)** | `browser_eval`, `browser_storage`, `browser_console`, `browser_network` (`start`, `list`, `body`, `clear`, `discover`), `browser_cdp` (`send`, `detach`, `detach_all`, `useDirectCdp`) |

---

## Verification

```bash
npm run verify
```

Runs:
1. Syntax validation (`node --check`) across all 12 JS/MJS files, MV3 manifest v3.0.0 & permission checks, icon verification, and `.gitignore` secret hygiene checks.
2. Isolated unit tests for `server/flows.mjs` (save/list/filter/interpolate/traces/delete) and `server/cdp-fallback.mjs` (probe, target lookup, direct CDP command, background screenshot).
3. Live Hub security checks (`HTTP 403` on untrusted web `Origin`, `HTTP 401` on invalid token, per-client `clientId` isolation).
4. Dual concurrent MCP stdio clients testing all **27 tools**, prompt-injection `_securityWarning` spotlighting, and full `browser_flow` lifecycle end-to-end.

## License

[MIT](LICENSE)
