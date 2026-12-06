# Chrome Web Store submission guide

Use this text when submitting `dist/antigravity-chrome-connector-v3.0.0-cws.zip` in the Chrome Web Store Developer Dashboard. Build the clean zip first with `npm run pack:cws`.

## Single purpose description

Antigravity Chrome Connector bridges Chrome and Brave tabs to a local Model Context Protocol server on `127.0.0.1` so the user's local AI coding assistant can inspect pages, run user-initiated actions, and replay saved browser workflows with explicit safety controls.

## Permission justifications

- `tabs`: List, search, open, focus, reload, and close tabs at the user's request, and check URLs against the user's Protected Domains list before running any action.
- `tabGroups`: Place agent-opened tabs into a dedicated purple "Antigravity" tab group and enforce the "Group Only" isolation scope.
- `activeTab`: Resolve and interact with the user's active tab when "Active Tab" scope is selected.
- `scripting`: Inject the bundled local `content-engine.js` script on demand to extract interactive elements, read page text or Markdown, render temporary Set-of-Marks overlays, and run same-origin `fetch` calls when enabled.
- `storage`: Persist user settings, Protected Domains, and the locally paired authentication token in `chrome.storage.local`.
- `alarms`: Run a 1-minute Manifest V3 watchdog that reconnects the local WebSocket hub if closed and detaches any idle `chrome.debugger` sessions after 30 seconds.
- `sidePanel`: Display the persistent Antigravity control panel with live action logs, Pause control, and Approve or Deny prompts.
- `debugger`: Attach `chrome.debugger` ephemerally on demand for hardware-trusted input, accessibility tree snapshots (`Accessibility.getFullAXTree`), file input uploads (`DOM.setFileInputFiles`), background tab screenshots without stealing focus, page script evaluation (`Runtime.evaluate`), console logs, and network inspection. One-shot commands detach immediately, and persistent sessions auto-detach after 30 seconds of inactivity.
- `cookies`: Read cookies for the active tab URL when the user invokes `browser_storage` for debugging.
- `downloads`: List, wait for, or cancel browser downloads when the user invokes `browser_downloads`.
- Host permissions (`<all_urls>`): Users automate and inspect arbitrary websites they navigate to during development and research. Access is always gated by the user's Pause toggle, Tab Control Scope, Protected Domains denylist, and optional high-risk Approve or Deny gate.

## Remote code justification

This extension does not load or execute remote code. All JavaScript files are bundled inside the zip package. `npm run pack:cws` enforces zero `eval()` and zero `new Function()` calls in `extension/`.

## Privacy policy URL

`https://github.com/TPZZ759/antigravity-chrome-connector/blob/main/PRIVACY.md`

## Reviewer test instructions

1. Install Node.js 20 or newer and run `npx antigravity-chrome-connector pair` in a terminal.
2. The terminal starts the local hub on `127.0.0.1:18792` and prints a single-use 6-digit pairing code.
3. Click the Antigravity Chrome Connector toolbar icon, enter the 6-digit code, and click Pair.
4. Confirm the status indicator turns green (`Online`) and test the Pause, Tab Control Scope, Protected Domains, Record Flow, and Security toggles in the popup and side panel.
