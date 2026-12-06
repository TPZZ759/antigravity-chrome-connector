<p align="center">
  <img src="assets/hero-banner.jpg" alt="Antigravity Chrome Connector v3.0 banner" width="100%" />
</p>

<p align="center">
  <a href="https://github.com/TPZZ759/antigravity-chrome-connector/releases"><img src="https://img.shields.io/badge/version-3.0.0-6366f1?style=for-the-badge" alt="Version 3.0.0" /></a>
  <img src="https://img.shields.io/badge/MCP_Tools-27-10b981?style=for-the-badge" alt="27 MCP Tools" />
  <img src="https://img.shields.io/badge/Chrome_%26_Brave-MV3-7c3aed?style=for-the-badge" alt="Chrome and Brave MV3" />
  <img src="https://img.shields.io/badge/WebMCP-Ready-0891b2?style=for-the-badge" alt="WebMCP Ready" />
  <a href="PRIVACY.md"><img src="https://img.shields.io/badge/100%25_Local-127.0.0.1-0f172a?style=for-the-badge" alt="100 percent local" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-475569?style=for-the-badge" alt="MIT License" /></a>
</p>

# Antigravity Chrome Connector v3.0.0

Antigravity Chrome Connector is a Manifest V3 extension for Chrome and Brave paired with a local WebSocket hub and a 27-tool Model Context Protocol server. It works with Google Antigravity, Claude Code, and Cursor.

The bridge connects directly to your existing logged-in browser profile at roughly 1 ms local round-trip latency. Standard reading, clicks, typing, and viewport screenshots run without attaching `chrome.debugger`, so you do not see the debugging infobar during normal browsing.

## Visual tour

### Set-of-Marks v2 live overlay

`browser_screenshot(annotate=true)` draws role-colored `[ref]` badges over visible controls in both the main frame and accessible iframes, avoids badge collisions, and removes the overlay right after capture. Buttons use indigo, links use cyan, text inputs use green, and selects or checkboxes use amber.

<p align="center">
  <img src="assets/som-v2-demo.png" alt="Set-of-Marks v2 live overlay" width="100%" />
</p>

### Extension popup and side panel

The control panel shows connection status, latency, active agent count, a prompt-injection shield counter, a macro flow recorder, an inline Approve or Deny banner for high-risk actions, tab scope controls, a Protected Domains list, and live action logs.

<p align="center">
  <img src="assets/control-panel.png" alt="Antigravity Chrome Connector v3.0 control panel" width="380" />
</p>

## What it does

### Page reading and element discovery

- **Closed Shadow DOM and iframe traversal.** The content script calls `chrome.dom.openOrClosedShadowRoot()` to inspect closed Web Components and indexes subframe elements as `[f<frameId>:<ref>]` without attaching `chrome.debugger`.
- **Self-healing element references.** Each `[ref]` stores a semantic fingerprint containing its role, label, `data-testid`, id, name, placeholder, and container label. When a frontend framework remounts a button between turns, the engine matches the fingerprint and completes the click in under 3 ms instead of throwing a stale reference error.
- **Container context and ARIA state.** Snapshots add a short container prefix like `[ctx: "edge-gateway-v3"]` when duplicate buttons share a label, and report `required`, `readonly`, `invalid`, `busy`, `pressed`, `current`, `covered`, and `file-input` states.
- **Markdown extraction.** `browser_read_page(mode="markdown")` isolates the main article or `<main>` block, strips navigation and footer noise, and formats headings, lists, code blocks, links, and tables as Markdown. This cuts reading tokens by 60 to 80 percent compared to raw text dumps.
- **Accessibility tree snapshots and micro-diffs.** `browser_snapshot(mode="axtree")` queries `Accessibility.getFullAXTree` for canvas apps and Google Docs. Enabling Auto Micro-Diff returns compact `+added` and `-removed` element deltas inside click and type responses so the agent skips extra snapshot turns.

### WebMCP, replayable flows, and browser actions

- **WebMCP discovery and execution.** Snapshots detect imperative tools exposed on `navigator.modelContext` or `document.modelContext` as well as declarative `<form toolname="...">` elements. `browser_webmcp` lists and invokes those tools with typed JSON arguments.
- **Saved flows and authenticated fetch.** Record steps from the extension panel or save `browser_batch` workflows and discovered API endpoints (`browser_network(action="discover")`) into `~/.antigravity-chrome/flows/` with `{{param}}` substitution. `browser_fetch` runs same-origin `fetch()` calls inside the tab using its active cookies and headers in under 20 ms.
- **Single-call batching.** `browser_batch` runs up to 30 actions in one MCP call with mutation-based DOM settle waits, URL or text assertions, and an optional final snapshot.
- **Files, dialogs, downloads, and coordinates.** `browser_upload` attaches local files to `<input type="file">`. `browser_dialog` handles `alert`, `confirm`, and `prompt` boxes before they block scripts. `browser_downloads` lists, waits for, and cancels downloads. `browser_click`, `browser_hover`, and `browser_scroll` accept `x` and `y` coordinates for `<canvas>` and chart widgets. `browser_tabs` supports fuzzy search across open tabs and tab group listing.

### Quiet background operation

- **Background screenshots without stealing focus.** When Background Mode is on, `browser_screenshot` captures inactive tabs via ephemeral CDP without switching your active window or tab.
- **Ephemeral debugger detach.** One-shot CDP calls (`trusted` input, `upload`, `eval`, `fullPage` screenshots, `axtree`) detach `chrome.debugger` in `finally` as soon as they finish. Persistent `console`, `network`, and raw `cdp` sessions auto-detach after 30 seconds of inactivity.
- **Multi-agent isolation and direct CDP fallback.** Concurrent MCP clients share `127.0.0.1:18792`, each receiving its own `clientId` snapshot diff history, tab lease tracking, and JSONL trace entries in `~/.antigravity-chrome/traces/`. If Chrome or Brave runs with `--remote-debugging-port=9222`, `useDirectCdp=true` can fall back to port `9222` directly.

### Security and prompt-injection defense

- **Prompt-injection firewall.** Before page text returns to the model, the content script strips invisible Unicode tag, bidi, and zero-width characters, drops micro-font, offscreen, and same-color camouflaged text nodes, and flags suspicious instruction patterns with a `_securityWarning` field and a live Shield counter in the panel.
- **High-risk approval gate.** When Confirm High-Risk Actions is enabled, clicks on payment, checkout, or account-deletion buttons and typing into password or credit-card fields pause and show an inline Approve or Deny card in the extension popup and side panel.
- **Localhost boundaries and user controls.** The hub binds strictly to `127.0.0.1`, verifies a 256-bit shared token with `crypto.timingSafeEqual`, and rejects `http://` or `https://` WebSocket origins with HTTP `403`. Users can pause automation in one click, lock agents to the purple Antigravity tab group or the active tab, block sensitive hostnames in Protected Domains, and turn JavaScript evaluation off.

## Comparison

| Capability | Standard CDP MCP | Typical extension MCP | Antigravity Chrome Connector v3.0 |
| :--- | :---: | :---: | :---: |
| Uses your logged-in Chrome or Brave profile | Requires remote debug flag | Yes | Yes, zero flags required |
| Banner-free normal browsing and ephemeral CDP | No | Partial | Yes, immediate detach and 30s idle timer |
| Closed Shadow DOM, iframes, and AXTree mode | Partial | Open Shadow only | Yes, Closed Shadow, `[f<id>:<ref>]`, and AXTree |
| Self-healing refs after SPA remounts | No | No | Yes, under 3 ms semantic matching |
| Markdown extraction and Auto Micro-Diffs | No | No | Yes, 60 to 90 percent fewer tokens |
| WebMCP discovery and invocation | No | No | Yes (`browser_webmcp`) |
| Replayable flows and authenticated fetch | No | No | Yes (`browser_flow`, `browser_fetch`, Record UI) |
| Background screenshots and Set-of-Marks v2 | Partial | No | Yes (`background=true`, cross-frame `annotate=true`) |
| Prompt-injection firewall and approval gate | No | No | Yes (firewall and inline Approve or Deny UI) |
| Concurrent agent isolation and direct CDP fallback | No | Limited | Yes (per-client hub and optional port 9222) |

## Architecture

```mermaid
flowchart LR
    AG1["AI Client 1 (MCP stdio, 27 tools)"] --> HUB
    AG2["AI Client 2 (MCP stdio, 27 tools)"] --> HUB
    HUB["Localhost WS Hub 127.0.0.1:18792 (256-bit token, Origin guard, 6-digit pairing)"] <--> EXT["Chrome and Brave MV3 Worker (background.js)"]
    HUB <--> STORE["Flows and Traces (~/.antigravity-chrome/)"]
    HUB -.->|"Optional useDirectCdp"| DCDP["Direct CDP Fallback (127.0.0.1:9222)"]
    EXT -->|"Banner-free path"| ENG["Content Engine (Closed Shadow, iframes, self-heal, SoM v2, WebMCP, firewall)"]
    EXT -->|"Ephemeral CDP (30s idle)"| CDP["chrome.debugger (AXTree, upload, eval, console, network, background capture)"]
    EXT <--> UI["Popup and Side Panel (Pairing, Approvals, Record Flow, Shield, Pause, Scope, Domains)"]
```

## Quick start

### Option 1: Zero-clone install with npx and 6-digit pairing

1. Install the extension from the [latest GitHub Release zip](https://github.com/TPZZ759/antigravity-chrome-connector/releases) (or Chrome Web Store once listed) by loading it in `chrome://extensions` or `brave://extensions`.
2. Add the MCP server to your AI client config:

```json
{
  "mcpServers": {
    "antigravity-chrome": {
      "command": "npx",
      "args": ["-y", "antigravity-chrome-connector"]
    }
  }
}
```

3. Pair the extension with your local hub once:

```bash
npx -y antigravity-chrome-connector pair
```

4. Enter the 6-digit code in the Antigravity Chrome Connector popup and click Pair. The badge turns green (`ON`).

### Option 2: Clone and run from source

```bash
git clone https://github.com/TPZZ759/antigravity-chrome-connector.git
cd antigravity-chrome-connector
npm install
npm run setup
```

`npm run setup` generates a 256-bit auth token in `~/.antigravity-chrome/config.json`, writes the gitignored `extension/bridge.config.json`, builds the icons, registers `antigravity-chrome` in Antigravity (pass `--client claude` or `--client cursor` for other clients), and installs the companion skill file. Load the `extension/` folder unpacked in `chrome://extensions` or `brave://extensions`.

### Optional Chrome and Brave launch flags

Normal browsing and DOM actions never trigger the `"started debugging this browser"` infobar. If you want Chrome or Brave to hide that infobar even during active `console`, `network`, or `axtree` CDP sessions, add `--silent-debugger-extension-api` to your browser shortcut target. Add `--remote-debugging-port=9222` as well if you want the optional Direct-CDP fallback (`useDirectCdp=true`).

## Tool catalog (27 tools)

| Category | Tools |
| :--- | :--- |
| Session and tabs (3) | `browser_status`, `browser_tabs` (`list`, `open`, `close`, `focus`, `reload`, `group`, `search`, `groups`), `browser_navigate` |
| Reading, discovery, and visuals (4) | `browser_snapshot` (`diff`, `mode="axtree"`, `includeFrames`, `viewportOnly`), `browser_find` (`query`, `role`, `container`, `selector`), `browser_read_page` (`markdown`, `text`, `links`, `tables`, `forms`, `html`), `browser_screenshot` (`background=true`, `annotate=true`, `fullPage`, `useDirectCdp`) |
| Interaction and batching (9) | `browser_click`, `browser_hover`, `browser_drag`, `browser_type`, `browser_select`, `browser_press_key`, `browser_scroll`, `browser_wait`, `browser_batch` |
| Files, dialogs, and downloads (3) | `browser_upload`, `browser_dialog` (`arm`, `handle`, `status`), `browser_downloads` (`list`, `wait`, `cancel`) |
| WebMCP, flows, and APIs (3) | `browser_webmcp` (`list`, `call`), `browser_flow` (`save`, `list`, `get`, `run`, `delete`, `from_recording`, `traces`), `browser_fetch` |
| Inspection and ephemeral CDP (5) | `browser_eval`, `browser_storage`, `browser_console`, `browser_network` (`start`, `list`, `body`, `clear`, `discover`), `browser_cdp` (`send`, `detach`, `detach_all`, `useDirectCdp`) |

## Packaging and verification

```bash
npm run verify
npm run pack:cws
```

`npm run verify` checks syntax across all 12 JavaScript files, verifies MV3 manifest and CSP compliance (zero `eval` or `new Function` in `extension/`), runs unit tests for `server/flows.mjs` and `server/cdp-fallback.mjs`, tests Hub security (`403` on web origins, `401` on invalid tokens, single-use 6-digit pairing), and runs two concurrent MCP clients across all 27 tools.

`npm run pack:cws` builds a clean Chrome Web Store zip in `dist/` with `bridge.config.json` excluded. See [PRIVACY.md](PRIVACY.md) and [docs/CWS_SUBMISSION.md](docs/CWS_SUBMISSION.md) for store submission details.

## License

[MIT](LICENSE)
