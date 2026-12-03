# Antigravity Chrome Plugin

Control your real, live Google Chrome window directly from Antigravity — inspect pages across Shadow DOM and iframes, work inside your existing logged-in sessions, capture Set-of-Mark annotated or element-cropped screenshots, upload/download files, drag-and-drop, emulate mobile devices, inspect console and network response bodies, record interactive session replays, and search Chrome history or bookmarks with built-in safety guardrails.

## Architecture & Feature Overview

Antigravity Chrome uses a **zero-dependency**, low-latency local architecture (**29 MCP tools**):

```text
Antigravity Session(s)
  └── MCP stdio server (server/mcp-server.mjs)
        └── Unix Domain Socket (~/.antigravity-chrome/bridge.sock, mode 0600)
              └── Singleton Bridge Daemon (server/bridge-daemon.mjs)
                    └── Loopback WebSocket (ws://127.0.0.1:18792/ws)
                          └── Chrome MV3 Extension (extension/)
```

- **Multi-session support**: Multiple Antigravity windows/conversations can share one live Chrome connection simultaneously.
- **Zero external packages**: Pure Node.js ESM (`>= 20`) and vanilla MV3 JavaScript — no `npm install`, fast startup, and offline-ready.
- **Rich real-browser capabilities**:
  - **Shadow DOM & iframe piercing**: Automatically reads open `shadowRoot` trees and accessible subframes with frame-scoped refs (`f<frameId>_ref_<N>`).
  - **Visual perception**: Set-of-Mark numbered badge overlays (`annotate: true`) and element-cropped screenshots (`ref` + `padding`).
  - **Full web-app workflows**: File uploads (`chrome_upload_file`), download tracking/waiting (`chrome_downloads`), smooth pointer drag-and-drop (`chrome_drag`), native JS dialog handling (`chrome_handle_dialog`), mobile/tablet/dark-mode emulation (`chrome_emulate`), network response body inspection (`includeBody: true`), interactive HTML session replay (`chrome_session_replay` + Side Panel Replay bar), and history/bookmarks search (`chrome_history_search`, `chrome_bookmarks_search`).
- **Low-latency fast path**:
  - `chrome_batch` runs up to 20 UI steps sequentially inside Chrome in a single MCP/IPC/WebSocket round-trip.
  - `readPage: true` on `chrome_tabs_create` and `chrome_navigate` returns the interactive `ref_N` snapshot immediately upon `domcontentloaded`.
  - `viewportOnly: true` on `chrome_read_page` skips off-screen subtrees on large SPAs, while `chrome_screenshot` defaults to fast JPEG (`quality: 75`) and compact MCP JSON shrinks large payloads.
  - `TCP_NODELAY`, linear-time chunked NDJSON/WS framing, async bridge warmup on MCP `initialize`, direct content-script sends, non-blocking overlays, and a 5-minute CDP idle-detach window keep active sessions snappy.
- **Hardened local transport**: Loopback-only (`127.0.0.1`), strict `chrome-extension://<id>` `Origin` header enforcement (blocks all web pages), and a per-install 256-bit constant-time verified auth token.

## 3-Step Installation

### Step 1: Provision config and install the Antigravity plugin

From the repository root, run:

```bash
./scripts/install.sh
```

This script:
1. Verifies Node.js `>= 20` and resolves your absolute `node` binary path (so macOS GUI sessions always find it).
2. Syncs `shared/protocol.mjs` into `extension/shared/protocol.mjs`.
3. Provisions `~/.antigravity-chrome/config.json` (`0600`) and `extension/config.local.json` (`0600`) with a shared 256-bit auth token.
4. Installs this plugin into `~/.gemini/config/plugins/antigravity-chrome/` with a resolved `mcp_config.json`.

### Step 2: Load the Chrome extension unpacked

1. Open `chrome://extensions` in Google Chrome.
2. Turn on **Developer mode** (top-right switch).
3. Click **Load unpacked** and select the `extension/` folder inside this repository.
4. Pin **Antigravity Chrome** to your toolbar (optional, for quick status & Pause/Stop access).

*(If you already loaded the extension before running `./scripts/install.sh`, updating permissions, or rotating your token, click the Reload icon on the extension card in `chrome://extensions`.)*

### Step 3: Verify setup

Run the built-in diagnostic tool:

```bash
node scripts/doctor.mjs
```

Then ask Antigravity to check `chrome_status` or inspect your active tab.

## Safety Features

- **Active-Control Overlay & Kill Switch**: Controlled tabs display a luminous indigo/violet border and a floating **Pause / Stop** pill so you always know when Antigravity is acting and can halt automation in one click.
- **Popup & Side Panel Controls**: Click the toolbar icon to view live connection status, pending browser dialog notices, pause/resume, emergency stop, one-click block/unblock the current domain, or open the full **Side Panel** with a streaming action timeline (expandable `chrome_batch` breakdowns) and one-click **Session Replay** Record / Stop / Export HTML controls.
- **Domain Blocklist**: Block sensitive sites (supports exact hostnames like `mail.example.com` and wildcards like `*.bank.com`).
- **Sensitive-Action Confirmations**: Enable **Confirm Sensitive Actions** in the Side Panel to require explicit Approve / Deny / Trust Domain confirmation for local file uploads (`chrome_upload_file`), JavaScript execution, form submits, destructive clicks, or navigating to untrusted domains (enforced per step inside `chrome_batch` too).
- **Chrome Protected URLs & Header Redaction**: `chrome://`, `devtools://`, `chrome-extension://`, and Chrome Web Store pages are always blocked, and network captures automatically redact `Authorization`, `Cookie`, `Set-Cookie`, `X-API-Key`, and `X-Auth-Token` headers.

## Troubleshooting

- **Extension shows "Disconnected"**:
  - The local bridge daemon auto-starts on demand when Antigravity calls a `chrome_*` tool (and warms up asynchronously on MCP `initialize`). To test it immediately, run `npm run bridge` in a terminal or call `chrome_status` in Antigravity, then click **Reconnect** in the extension popup.
- **Extension shows red `!` (`Auth Error`)**:
  - The token in Chrome does not match `~/.antigravity-chrome/config.json`. Run `./scripts/install.sh` (or `./scripts/install.sh --rotate-token`), then reload the extension in `chrome://extensions` (or click **Use Local Config File** in the Side Panel's Connection tab).
- **`DEBUGGER_ATTACH_FAILED` when using CDP tools**:
  - Chrome only allows one debugger per tab. If Chrome DevTools is open on the target tab, close DevTools for full CDP support (file uploads, drag-and-drop, dialog handling, emulation, response bodies, and full console/network capture; standard clicks, hovers, scrolls, page reads, and active-tab screenshots still work via fallback).
- **Antigravity doesn't list `antigravity-chrome` tools yet**:
  - Verify `node scripts/doctor.mjs` reports all plugin checks passing, and open the plugin in Antigravity's Customizations UI to confirm it is enabled.
- **Uninstall**:
  - Run `./scripts/uninstall.sh` (add `--purge-config` to also remove `~/.antigravity-chrome/` and `extension/config.local.json`), and remove the unpacked extension in `chrome://extensions`.
