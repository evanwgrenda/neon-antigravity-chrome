# Antigravity Chrome

**Antigravity Chrome** (`antigravity-chrome`) is a zero-dependency Antigravity plugin, local multi-session MCP bridge, and Manifest V3 Chrome extension that lets Antigravity inspect, perceive, and control your **real, live Google Chrome browser** — with your existing logged-in sessions, tabs, and built-in safety guardrails.

- **Zero external npm dependencies**: Pure Node.js ESM (`>= 20`) and vanilla MV3 JavaScript/HTML/CSS for instant startup and offline reliability.
- **Multi-session local bridge**: Multiple Antigravity conversations share a single live Chrome connection via an auto-started singleton bridge daemon (`~/.antigravity-chrome/bridge.sock`).
- **Complete real-browser toolkit (30 MCP tools)**: Shadow DOM & iframe piercing (`f<frameId>_ref_<N>`), Set-of-Mark annotated & element-cropped screenshots, local file uploads, download waiting, smooth drag-and-drop, native JS dialog handling, mobile/tablet/dark-mode device emulation, network response body inspection, interactive HTML session replay, Chrome history & bookmarks search, and human-in-the-loop 2FA/login handoffs (`chrome_request_handoff`).
- **Tailscale remote bridge, Lend-a-Tab & collapsed groups**: Optional `--host <tailscale-ip>` / WSS support so remote agents on your tailnet can drive your local Chrome window, 1-click **Lend Tab** opt-in isolation, and auto-collapsed background Antigravity tab groups.
- **Low-latency fast path**: Single-round-trip `chrome_batch` (1–20 steps), `readPage: true` on tab creation & navigation, `viewportOnly: true` SPA page snapshots, fast JPEG screenshots (`quality: 75`), `domcontentloaded` navigation default, `TCP_NODELAY` & O(n) NDJSON/WebSocket framing, async bridge warmup, and 5-minute CDP idle-detach reuse.

---

## ✦ Fork & Guided Setup (60-Second Interview)

1. Fork & clone this repo, then open it in **Google Antigravity** (or any Agent Skills-compatible tool).
2. Prompt: **`"Set this up for me"`**
3. The built-in `setup-antigravity-chrome` skill will interview you (port, safety preferences, domain blocklist), provision your 256-bit local auth token, install the plugin, run `doctor.mjs`, and walk you through loading `extension/` in Chrome.

---

## Quickstart

### 1. Install the plugin & provision auth config

```bash
./scripts/install.sh
```

This syncs `shared/protocol.mjs` into `extension/shared/protocol.mjs`, creates `~/.antigravity-chrome/config.json` (`0600`) and `extension/config.local.json` (`0600`) with a 256-bit shared token, and installs the plugin into `~/.gemini/config/plugins/antigravity-chrome/` with your resolved absolute `node` path.

### 2. Load the Chrome extension unpacked

1. Open `chrome://extensions` in Google Chrome.
2. Enable **Developer mode** (top-right).
3. Click **Load unpacked** and select the [`extension/`](./extension) directory.

### 3. Verify everything is ready

```bash
node scripts/doctor.mjs
```

---

## Tool Catalog (30 MCP Tools)

| Category | Tool | Purpose |
| :--- | :--- | :--- |
| **Status** | `chrome_status` | Bridge & extension connection status, pause state, active tab, `pendingDialog`, and safety settings |
| **Tabs** | `chrome_tabs_list` | List open tabs with IDs, titles, URLs, and Antigravity tab group membership |
| | `chrome_tabs_create` | Open a new `http://`/`https://` tab (Antigravity tab group by default; optional `readPage: true`) |
| | `chrome_tabs_close` | Close one or more tabs by ID |
| | `chrome_tabs_focus` | Focus a tab and optionally bring its window to the front |
| **Navigation** | `chrome_navigate` | Navigate to a URL, go back/forward, or reload (`domcontentloaded` default; optional `readPage: true`) |
| **Perception** | `chrome_read_page` | Compact accessibility & interactive DOM tree with Shadow DOM & iframe refs (`ref_N`, `f<frameId>_ref_<N>`), bounding boxes, and optional `viewportOnly: true` |
| | `chrome_get_page_text` | Extract clean, human-readable page or container text (piercing open Shadow DOM) |
| | `chrome_find` | Search elements by visible text/label, ARIA role, or CSS selector across Shadow DOM and iframes |
| | `chrome_screenshot` | Capture viewport, full page, Set-of-Mark annotated overlay (`annotate: true`), or element-cropped (`ref` + `padding`) MCP image (fast `jpeg` q75 default; explicit `png` supported) |
| **Interaction** | `chrome_click` | Trusted mouse click by `ref_N`/`f<frameId>_ref_<N>` or `(x, y)` with button, click count, and modifiers |
| | `chrome_hover` | Move cursor over an element or coordinates to trigger hover menus and tooltips |
| | `chrome_type` | Trusted keyboard text entry with optional `ref`, `clear`, `submit`, and `delayMs` |
| | `chrome_key` | Press DOM keys and shortcuts (e.g., `Enter`, `Escape`, `Meta+k`) |
| | `chrome_scroll` | Scroll by direction, pixel deltas, top/bottom, or scroll a `ref` into view |
| | `chrome_form_input` | Framework-safe value setting for inputs, textareas, selects, checkboxes, radios, and contenteditable |
| | `chrome_drag` | Smooth trusted CDP pointer drag-and-drop between elements or coordinates (`steps` 1–50) |
| | `chrome_wait` | Wait for duration, CSS selector, visible text appearance/disappearance, or URL match |
| **Files & Dialogs** | `chrome_upload_file` | Attach 1–20 local file paths to `<input type="file">` via CDP `DOM.setFileInputFiles` (marked sensitive) |
| | `chrome_downloads` | List recent Chrome downloads (`action: "list"`) or wait for a download to complete (`action: "wait"`) |
| | `chrome_handle_dialog` | Accept or dismiss open native JS `alert()`, `confirm()`, `prompt()`, or `beforeunload` dialogs |
| **Emulation** | `chrome_emulate` | Emulate mobile/tablet/desktop viewports, custom DPR/User-Agent, and `prefers-color-scheme` (`preset: "reset"` restores) |
| **Diagnostics** | `chrome_javascript` | Evaluate JS expressions or async bodies in the page `MAIN` world |
| | `chrome_read_console` | Read buffered console logs and uncaught exceptions captured via CDP |
| | `chrome_read_network` | Read buffered network requests/responses (redacted auth/cookie headers; optional text/JSON `includeBody: true`) |
| **Batching** | `chrome_batch` | Execute 1–20 sequential browser actions in a single round-trip with inherited `tabId`, `stopOnError`, and per-step safety checks |
| **Replay & Data** | `chrome_session_replay` | Start, stop, inspect, clear, or export standalone interactive HTML/JSON session replay filmstrips |
| | `chrome_history_search` | Search Chrome browsing history by title/URL query and optional time range |
| | `chrome_bookmarks_search` | Search saved Chrome bookmarks by title or URL query |
| **Handoff** | `chrome_request_handoff` | Pause for human login/2FA/passkey/CAPTCHA/payment, focus tab, detach debugger, and resume when the user clicks Continue |

---

## Feature & Performance Highlights

- **Shadow DOM & iframe support**: Open `shadowRoot` trees and accessible subframes are traversed by default (`includeShadowDom`, `includeFrames`), emitting `f<frameId>_ref_<N>` refs that work seamlessly across clicks, typing, drag-and-drop, file uploads, and element-cropped screenshots.
- **Visual Set-of-Mark & element crops**: `chrome_screenshot({ annotate: true })` renders numbered `ref_N` badges over interactive controls (and always cleans them up in `finally`), while `chrome_screenshot({ ref: "ref_N" })` captures a tightly cropped image of a single element.
- **Single-round-trip batching (`chrome_batch`)**: Collapse multi-step UI sequences (click, type, key, wait, read_page) into one MCP/IPC/WebSocket exchange with a single overlay update.
- **One-shot navigate + read (`readPage: true`)**: Open or navigate a tab and receive its interactive `ref_N` tree in the same response, defaulting to `waitUntil: "domcontentloaded"`.
- **Fast transfers & warm connections**: Native `Element.checkVisibility()` + optional `viewportOnly: true`, default JPEG screenshots (`quality: 75`), compact JSON MCP serialization, `TCP_NODELAY`, linear-time chunked NDJSON & WebSocket framing, async bridge warmup on MCP `initialize`, direct content-script messaging, debounced action-log persistence, and 5-minute CDP session reuse.
- **Interactive Session Replay**: Record workflows via `chrome_session_replay` or the Side Panel's Replay strip and export a self-contained dark-themed HTML filmstrip viewer (with strict HTML escaping).

---

## Safety & Security

- **Hardened local transport**: Loopback-only `127.0.0.1` WebSocket server validating strict `chrome-extension://<32-char-id>` `Origin` headers (blocking all web pages), 256-bit constant-time verified token auth, and `0600` config/socket permissions.
- **Visual control overlay & instant kill switch**: Controlled tabs display an isolated Shadow DOM indigo/violet glow border and floating **Pause / Stop** pill, mirrored in the extension Popup and Side Panel (alongside live `pendingDialog` notices).
- **Domain blocklist & restricted URLs**: Always blocks `chrome://`, `devtools://`, `chrome-extension://`, and Chrome Web Store URLs, plus user-configurable domain patterns (`example.com`, `*.bank.com`).
- **Optional sensitive-action confirmations**: Enable **Confirm Sensitive Actions** in the Side Panel to gate local file uploads (`chrome_upload_file`), `chrome_javascript`, form submissions, destructive clicks, and untrusted-domain navigation behind interactive Approve / Deny / Trust Domain cards (enforced per step inside `chrome_batch`).
- **Secret protection**: Network logs automatically redact `authorization`, `proxy-authorization`, `cookie`, `set-cookie`, `x-api-key`, and `x-auth-token`.

---

## Commands & Maintenance

```bash
npm run check            # Syntax-check all .js / .mjs files
npm run sync:protocol    # Sync shared/protocol.mjs -> extension/shared/protocol.mjs
npm test                 # Run zero-dependency node:test suites
node scripts/doctor.mjs  # Run installation & runtime diagnostics (--json supported)
./scripts/uninstall.sh   # Stop bridge daemon and remove installed plugin (--purge-config optional)
```

---

## Documentation

- [System Architecture](docs/ARCHITECTURE.md) — Transport, keepalive, CDP lifecycle, and security design
- [Wire Protocol & Contracts](docs/PROTOCOL.md) — MCP schemas, Bridge/Extension WebSocket protocol, Unix socket NDJSON IPC, and extension messages
- [Plugin User Guide](plugin/README.md) — Setup walkthrough, safety controls, and troubleshooting

---

> *Personal creative sprint built on my own time. Code, opinions, and neon choices are my own.*
