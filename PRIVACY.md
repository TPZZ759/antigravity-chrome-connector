# Privacy policy

Antigravity Chrome Connector runs locally on your machine. The extension communicates only with your local WebSocket hub at `127.0.0.1` (`ws://127.0.0.1:18792` by default).

## Data collection

Antigravity Chrome Connector does not collect, store, transmit, or sell user data to any developer server or third-party analytics service.

1. No remote servers. All WebSocket and HTTP pairing traffic stays on `127.0.0.1`.
2. No telemetry or tracking. The extension contains no analytics SDKs, crash reporters, or external network beacons.
3. No remote code. All extension scripts are bundled inside the package and contain no `eval` or `new Function` calls.

## Data processed locally

When you actively pair the extension with your local MCP client, the extension reads only the tab data requested by your local AI client:

- Page text, interactive elements, screenshots, and WebMCP tool definitions from tabs you allow.
- Cookies and storage values when you explicitly call `browser_storage` on an allowed tab.
- Console messages and network request metadata when you explicitly call `browser_console` or `browser_network`.
- Download filenames and status when you explicitly call `browser_downloads`.

That data passes over `127.0.0.1` to the local AI client you configured. Any downstream handling of that data is governed by the AI client you choose to run.

## Local storage

The extension stores your local settings in `chrome.storage.local`, including the local hub URL, your 256-bit local authentication token, your Protected Domains list, and your panel toggles. The local server stores configuration, saved flows, and optional action traces inside `~/.antigravity-chrome/` on your machine.

## User controls

You control access at all times from the extension popup and side panel:

- Pause Agent stops all automation immediately.
- Tab Control Scope restricts access to all tabs, the Antigravity tab group only, or the active tab only.
- Protected Domains blocks all reading and interaction on listed hostnames.
- Allow JS Eval turns page script evaluation on or off.
- Prompt-Injection Firewall sanitizes hidden DOM text and invisible Unicode characters before returning page text.
- Confirm High-Risk Actions pauses before payment, checkout, deletion, or password actions until you click Approve or Deny.

## Contact

Report privacy or security issues at https://github.com/TPZZ759/antigravity-chrome-connector/issues.
