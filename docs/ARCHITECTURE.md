# Antigravity Chrome — System Architecture

## 1. Overview & Goals

**Antigravity Chrome** (`antigravity-chrome`) is a zero-dependency, macOS-first Antigravity plugin and Manifest V3 Chrome extension that lets Antigravity inspect, perceive, and control the user's **real, live Google Chrome window** (logged-in sessions, existing tabs, extensions, DevTools state) with safety guardrails and feature parity with Claude in Chrome.

### Core Design Principles

1. **Zero External Dependencies**: Pure Node.js ESM (`"type": "module"`, Node >= 20, built-in `node:http`, `node:net`, `node:crypto`, `node:fs`, `node:test`) and vanilla MV3 JavaScript/HTML/CSS. No `npm install`, no bundler, offline-buildable in sandbox, and sub-50ms MCP server cold startup.
2. **Multi-Session Local Bridge**: Multiple Antigravity conversations/windows can spawn independent MCP stdio servers concurrently while sharing a single live Chrome extension connection through a singleton local Bridge Daemon.
3. **Defense-in-Depth Security**: Loopback-only (`127.0.0.1`), strict `chrome-extension://<32-char-id>` `Origin` header validation (blocking all web pages), 256-bit constant-time verified per-install auth token, `0600` config/socket permissions, restricted-URL blocking, user-editable domain blocklist, optional sensitive-action confirmation prompts, and an instant Pause/Stop kill switch.
4. **Trusted Browser Interaction**: Uses `chrome.debugger` (Chrome DevTools Protocol) lazily on demand for trusted `Input.*` mouse/keyboard/wheel events, `Runtime.*` evaluation/console capture, and `Network.*` monitoring, with automatic idle detach and graceful DOM fallback if DevTools is open.
5. **100% Antigravity Plugin Compliance**: Ships a valid plugin bundle in `plugin/` (`plugin.json`, `mcp_config.json`, `skills/chrome-control/SKILL.md`, `rules/AGENTS.md`, `assets/logo.svg`, `README.md`) adhering strictly to Antigravity's customization spec.

---

## 2. High-Level Topology

```text
+-----------------------------------+      +-----------------------------------+
| Antigravity Session A             |      | Antigravity Session B             |
| (Language Server / Agent)         |      | (Language Server / Agent)         |
+----------------+------------------+      +-----------------+-----------------+
                 | MCP JSON-RPC 2.0                          | MCP JSON-RPC 2.0
                 | (stdio NDJSON)                            | (stdio NDJSON)
                 v                                           v
+----------------+------------------+      +-----------------+-----------------+
| server/mcp-server.mjs (PID 1)     |      | server/mcp-server.mjs (PID 2)     |
| - Translates MCP tools/list|call  |      | - Auto-starts bridge on demand    |
| - Validates args via shared/      |      | - Routes via Unix socket          |
+----------------+------------------+      +-----------------+-----------------+
                 |                                           |
                 +---------------------+---------------------+
                                       | Unix Domain Socket (mode 0600)
                                       | ~/.antigravity-chrome/bridge.sock (NDJSON)
                                       v
                 +-------------------------------------------+
                 | server/bridge-daemon.mjs (Singleton)      |
                 | - IPC server (Unix socket)                |
                 | - Pure-Node RFC 6455 WS server            |
                 |   127.0.0.1:18792 (/ws, /health)          |
                 | - Origin + constant-time token auth       |
                 | - Request multiplexer, timeouts, state    |
                 +---------------------+---------------------+
                                       | Loopback WebSocket (ws://127.0.0.1:18792/ws)
                                       | 20s app ping/pong keepalive + backoff
                                       v
+------------------------------------------------------------------------------+
| Google Chrome (User's Live Browser) — MV3 Extension (`extension/`)           |
|                                                                              |
|  +------------------------------------------------------------------------+  |
|  | background/service-worker.mjs (ES Module)                              |  |
|  | - WS client + chrome.alarms watchdog + auto-reconnect                  |  |
|  | - Safety policy engine (pause, restricted URLs, blocklist, confirm)    |  |
|  | - Tab & Antigravity Tab Group manager                                  |  |
|  | - Lazy chrome.debugger CDP controller + console/network ring buffers   |  |
|  +-----------+------------------------------------------+-----------------+  |
|              | chrome.tabs.sendMessage                  | chrome.runtime     |
|              v                                          v                    |
|  +------------------------------+        +--------------------------------+  |
|  | content/content-script.js    |        | sidepanel/ & popup/            |  |
|  | - Accessibility/DOM tree     |        | - Connection status & badge    |  |
|  |   + stable ref_1..ref_N map  |        | - Pause / Resume / Stop switch |  |
|  | - Page text & element find   |        | - Live action log timeline     |  |
|  | - Form input & DOM fallbacks |        | - Confirmation prompt cards    |  |
|  | - Shadow DOM control border, |        | - Domain blocklist & settings  |  |
|  |   floating Pause/Stop pill,  |        +--------------------------------+  |
|  |   click ripple & confirm UI  |                                            |
|  +------------------------------+                                            |
+------------------------------------------------------------------------------+
```

---

## 3. Repository Layout & Ownership Boundaries

```text
antigravity-chrome/
├── package.json                       # Root ESM package (zero deps, check/test/sync scripts)
├── docs/
│   ├── ARCHITECTURE.md                # This system design document
│   └── PROTOCOL.md                    # Exact MCP, IPC, WebSocket & extension wire contracts
├── shared/
│   ├── protocol.mjs                   # Canonical pure ESM protocol (ZERO Node imports)
│   └── config.mjs                     # Node-only config/paths/token loader with env overrides
├── server/                            # [Worker: server]
│   ├── ws-server.mjs                  # Pure-Node RFC 6455 WebSocket server (fragmentation, ping/pong, close)
│   ├── bridge-daemon.mjs              # Singleton daemon: Unix socket IPC + loopback WS + /health
│   ├── bridge-client.mjs              # Unix socket IPC client + detached daemon auto-starter
│   └── mcp-server.mjs                 # Stdio MCP JSON-RPC 2.0 server entrypoint
├── extension/                         # [Worker: extension]
│   ├── manifest.json                  # Manifest V3 manifest
│   ├── shared/
│   │   └── protocol.mjs               # Verbatim sync of ../../shared/protocol.mjs
│   ├── config.local.json              # Generated by scripts/install.sh (gitignored; optional at load)
│   ├── assets/
│   │   ├── icon-16.png / 48.png / 128.png (or SVG/PNG icons generated cleanly)
│   ├── background/
│   │   ├── service-worker.mjs         # Main MV3 service worker & message router
│   │   ├── ws-client.mjs              # WS client, hello auth, 20s heartbeat, exponential backoff
│   │   ├── cdp.mjs                    # Lazy chrome.debugger manager, trusted Input.*, console/network buffers
│   │   ├── safety.mjs                 # Pause state, restricted URLs, blocklist, confirmation queue
│   │   └── tabs.mjs                   # Tab targeting, Antigravity tab group, navigation helpers
│   ├── content/
│   │   └── content-script.js          # Isolated-world IIFE: ref registry, DOM tree, find, form input, Shadow DOM overlay
│   ├── popup/
│   │   ├── popup.html
│   │   ├── popup.css
│   │   └── popup.js
│   └── sidepanel/
│       ├── sidepanel.html
│       ├── sidepanel.css
│       └── sidepanel.js
├── plugin/                            # [Worker: plugin]
│   ├── plugin.json                    # Antigravity plugin manifest (strict spec fields only)
│   ├── mcp_config.json                # Default/template MCP stdio config (`antigravity-chrome`)
│   ├── README.md                      # User-facing documentation
│   ├── assets/
│   │   └── logo.svg                   # 128x128 square transparent SVG with ~10% margin
│   ├── rules/
│   │   └── AGENTS.md                  # Always-on safety & browser usage rules (no frontmatter)
│   └── skills/
│       └── chrome-control/
│           └── SKILL.md               # Progressive-disclosure browser control runbook
├── scripts/                           # [Worker: scripts]
│   ├── install.sh                     # Provisions token/config, syncs protocol, installs plugin to ~/.gemini/config/plugins/
│   ├── uninstall.sh                   # Cleanly removes plugin symlink/dir and stops daemon
│   └── doctor.mjs                     # Diagnostic CLI checking Node, config, bridge /health, plugin, extension sync
└── tests/                             # [Worker: tests]
    ├── protocol.test.mjs              # Unit tests for shared/protocol.mjs & shared/config.mjs + sync check
    ├── ws-server.test.mjs             # RFC 6455 framing, fragmentation, origin/auth rejection tests
    ├── bridge-e2e.test.mjs            # Full MCP stdio -> Bridge -> Mock Extension end-to-end tests
    └── plugin-manifest.test.mjs       # Validates plugin/ and extension/manifest.json compliance
```

---

## 4. Transport, Keepalive & Security Design

### 4.1 MCP Stdio <-> Bridge Daemon (Unix Domain Socket)

- **Why Unix Domain Socket?**
  - Fast local IPC with filesystem permission enforcement (`0600`, owned by the current user, inside `0700` `~/.antigravity-chrome/`).
  - Never opens an extra TCP port for MCP-to-bridge traffic.
  - Framing is **NDJSON** (one UTF-8 JSON object terminated by `\n`).
- **macOS `sun_path` Limit (104 bytes)**:
  - On macOS (`darwin`), `AF_UNIX` `sockaddr_un.sun_path` is limited to 104 bytes (103 usable bytes + NUL).
  - `~/.antigravity-chrome/bridge.sock` is ~45–55 bytes on standard macOS usernames.
  - Tests running under long `os.tmpdir()` paths (`/var/folders/...`) MUST pass a short `ANTIGRAVITY_CHROME_SOCKET` (e.g., `/tmp/agyc-<rand>.sock`) or short `ANTIGRAVITY_CHROME_DIR` (e.g., `/tmp/agyc-<rand>`). `shared/config.mjs` exposes `validateSocketPathLength()` to detect overflows upfront.
- **Auto-Start & Race Prevention**:
  1. When `server/mcp-server.mjs` receives a tool call (or during startup), `bridge-client.mjs` attempts to connect to `config.socketPath`.
  2. If `ENOENT` or `ECONNREFUSED`:
     - If `ECONNREFUSED`, verify whether the PID in `bridge.pid` is alive (`process.kill(pid, 0)`). Only unlink `bridge.sock` if no live daemon owns it.
     - Spawn `process.execPath` running `server/bridge-daemon.mjs` with `{ detached: true, stdio: 'ignore', env: process.env }` and call `child.unref()`.
     - Poll-connect with short backoff (`50ms, 100ms, 150ms, 250ms, 400ms`, up to 4s total).
  3. Inside `bridge-daemon.mjs`:
     - If binding the HTTP/WS port or Unix socket yields `EADDRINUSE` and an active daemon already responds on the socket, the duplicate daemon exits cleanly with code `0` so concurrent auto-starts converge on a single winner.
  4. **Idle Lifecycle**:
     - The bridge stays alive indefinitely while at least one MCP client OR Chrome extension is connected, and shuts down cleanly after `idleTimeoutMs` (default 10 minutes; `0` disables) with zero connected MCP clients. On `SIGINT`/`SIGTERM`, it closes sockets and unlinks `bridge.sock` and `bridge.pid`.

### 4.2 Bridge Daemon <-> Chrome Extension (Loopback RFC 6455 WebSocket)

- **Bind Address**: Strictly `127.0.0.1:<port>` (default `18792`). Never `0.0.0.0` or `::`.
- **Pure-Node RFC 6455 Server (`server/ws-server.mjs`)**:
  - Uses `node:http` `server.on('upgrade', ...)`.
  - Computes `Sec-WebSocket-Accept = base64(sha1(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))`.
  - Full frame state machine handling:
    - Client-to-server masking bit (mandatory per RFC 6455; close `1002` if unmasked).
    - 7-bit, 16-bit (`126`), and 64-bit (`127`) payload lengths.
    - Multi-frame continuation reassembly (`FIN=0` -> opcode `0x0` -> `FIN=1`) — critical for multi-megabyte Retina screenshots.
    - Control frames: Ping (`0x9` -> immediate Pong `0xA` echoing payload), Pong (`0xA`), Close (`0x8` -> echo close and end socket).
    - Hard payload cap (`MAX_WS_PAYLOAD_BYTES = 32 MiB`) -> close `1009` (`Message Too Big`).
- **Two-Layer Security Handshake**:
  1. **HTTP Upgrade Guard**:
     - Path must equal `/ws` (`404` otherwise).
     - `Origin` header MUST satisfy `isValidChromeExtensionOrigin(origin)` (`/^chrome-extension:\/\/[a-p]{32}$/`). Requests from `http://`, `https://`, `file://`, `null`, or missing `Origin` are rejected immediately with `403 Forbidden`.
     - Web pages cannot forge the `Origin` header in a browser, completely blocking cross-site WebSocket hijacking (CSWSH).
  2. **First-Frame Constant-Time Auth (`hello`)**:
     - Immediately upon `open`, the extension sends `{ type: "hello", protocolVersion, token, extensionId, extensionVersion, capabilities }`.
     - Bridge must receive valid `hello` within `AUTH_TIMEOUT_MS` (5 seconds).
     - Bridge validates `token` via `timingSafeTokenEqual(provided, config.token)` (SHA-256 + `crypto.timingSafeEqual`).
     - On failure/timeout: close WS with `4001` (`Unauthorized`).
     - On success: if a prior extension connection was open (e.g., MV3 SW restart), close the old socket with `4002` (`Replaced`), promote the new socket to active, and send `hello_ack`.
- **Health Endpoint (`GET http://127.0.0.1:<port>/health`)**:
  - No CORS headers (cannot be read by web pages).
  - Returns `{ ok: true, protocolVersion, extensionConnected, extensionVersion, paused, mcpClients, pid }` — **never exposes the auth token**.

### 4.3 MV3 Service Worker Keepalive & Reconnect

Chrome MV3 terminates idle service workers after ~30 seconds, **except** Chrome 116+ extends service worker lifetime whenever an active WebSocket sends or receives an application message within every 30-second window.

1. **20-Second Application Heartbeat**:
   - While WebSocket is authenticated, `ws-client.mjs` sends `{ type: "ping", ts }` every **20,000 ms** and Bridge replies immediately with `{ type: "pong", ts, serverTs }`.
   - Application-level text frames (unlike network-stack RFC ping frames) reliably reset Chrome's MV3 SW idle timer.
   - If no `pong` arrives within `HEARTBEAT_TIMEOUT_MS` (50,000 ms), client closes the dead socket and enters reconnect backoff.
2. **`chrome.alarms` Watchdog**:
   - Registers repeating alarm `antigravity-keepalive` (`periodInMinutes: 0.5`, Chrome 120+ minimum).
   - On alarm, `chrome.runtime.onStartup`, `chrome.runtime.onInstalled`, or Popup/Side Panel open, the SW calls `ensureConnected()`.
3. **Reconnect Backoff**:
   - Exponential backoff on disconnect: `500ms -> 1s -> 2s -> 4s -> 8s -> 15s (cap)` with ±20% jitter.
   - Resets to `500ms` after a successful `hello_ack`.
   - On close code `4001` (`Unauthorized`), switches to a slow `30s` retry (and sets red `!` extension badge) until the user updates the token or runs `scripts/install.sh` and clicks Reconnect.

### 4.4 Provisioning & Installation Flow (`scripts/install.sh`)

Chrome MV3 extensions cannot read `~/.antigravity-chrome/config.json` directly from disk. `scripts/install.sh` bridges this cleanly:

1. Detects absolute `node` path (e.g. `/opt/homebrew/bin/node`) — **critical on macOS** because GUI apps like Antigravity often spawn MCP servers with a minimal `PATH` lacking `/opt/homebrew/bin`.
2. Syncs `shared/protocol.mjs` -> `extension/shared/protocol.mjs` so both runtimes share byte-identical protocol definitions.
3. Calls `shared/config.mjs` (`ensureConfig()` + `writeExtensionLocalConfig()`):
   - Creates `~/.antigravity-chrome/` (`0700`) and `~/.antigravity-chrome/config.json` (`0600`) with `{ port: 18792, token: "<64-hex>" }` (preserving any existing token unless `--rotate-token` is passed).
   - Writes `extension/config.local.json` (`0600`, gitignored) with `{ port, token, provisionedAt }`.
   - On startup, the extension loads `fetch(chrome.runtime.getURL('config.local.json'))` cleanly — if absent (e.g., user loaded unpacked before running `install.sh`), it falls back to `chrome.storage.local` where the token/port can also be pasted in the Side Panel/Popup UI.
4. Installs the Antigravity plugin into `~/.gemini/config/plugins/antigravity-chrome/`:
   - Symlinks `plugin.json`, `README.md`, `assets`, `rules`, and `skills` from `<repo>/plugin/` (so repo updates stay live without dirtying git).
   - Writes `~/.gemini/config/plugins/antigravity-chrome/mcp_config.json` with the **resolved absolute `node` binary** and **resolved absolute `<repo>/server/mcp-server.mjs`** path.
5. Prints clear next steps: load `<repo>/extension` unpacked in `chrome://extensions` (Developer mode), reload extension if already loaded, and verify with `node scripts/doctor.mjs`.

---

## 5. Chrome Control & Perception Architecture

### 5.1 Element Reference (`ref_N`) System (`content/content-script.js`)

- Maintains a per-document `Map<string, WeakRef<Element>>` and reverse `WeakMap<Element, string>` (`ref_1`, `ref_2`, ...), plus a `generation` counter incremented on document load.
- Calling `chrome_read_page` or `chrome_find` assigns stable `ref_N` IDs to elements (reusing the same `ref_N` if the same DOM element was already assigned in this document!).
- Completely ignores the extension's own Shadow DOM overlay host (`#__antigravity_chrome_overlay__`).
- Computes accessible role (explicit ARIA `role` or implicit HTML role), accessible name (`aria-label`, `aria-labelledby`, `<label for>`, `alt`, `placeholder`, `title`, innerText), value, states (`disabled`, `checked`, `selected`, `expanded`, `focused`, `required`, `readonly`), visibility, and viewport bounding box (`x`, `y`, `width`, `height`, `cx`, `cy`).
- When an interaction tool receives `ref`, the service worker asks the content script (`CS_RESOLVE_REF`) to:
  1. Look up the `Element` (returning `ELEMENT_NOT_FOUND` if detached/missing).
  2. Scroll it into the viewport center if off-screen (`scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })`).
  3. Re-measure its bounding box and return `{ cx, cy, rect, tagName, role, label, isSubmit, isSensitiveControl }`.
- This guarantees coordinates are always fresh right before CDP dispatches a click!

### 5.2 Lazy `chrome.debugger` CDP Lifecycle (`background/cdp.mjs`)

- **Lazy Attach**: Only attaches `chrome.debugger.attach({ tabId }, '1.3')` when a tab actually needs CDP:
  - Trusted mouse/keyboard/wheel interactions (`chrome_click`, `chrome_hover`, `chrome_type`, `chrome_key`, `chrome_scroll`).
  - Diagnostics (`chrome_read_console`, `chrome_read_network`).
  - `chrome_javascript` (preferred over `chrome.scripting` so page CSP doesn't block evaluation).
  - `chrome_screenshot` when `fullPage: true`, `clip` is specified, or the target tab is not currently active.
- **Immediate Domain Enable**: Right after attach, enables `Runtime.enable` and `Network.enable` so console/network ring buffers (capped at `MAX_LOG_BUFFER_ENTRIES = 500` per tab) begin collecting events automatically.
- **Header Redaction**: `Network.*` recorder replaces values of `authorization`, `proxy-authorization`, `cookie`, `set-cookie`, `x-api-key`, and `x-auth-token` headers with `[REDACTED]`.
- **Idle Auto-Detach**: Resets a 60-second timer (`DEBUGGER_IDLE_DETACH_MS`) on every CDP action for that tab. When idle, calls `chrome.debugger.detach({ tabId })` to dismiss Chrome's debugging infobar automatically.
- **Immediate Detach on Stop/Pause/Close**: Detaches all attached tabs immediately when user pauses or triggers Emergency Stop, and cleans up state on `chrome.debugger.onDetach` and `chrome.tabs.onRemoved`.
- **Graceful DevTools Fallback**: If `chrome.debugger.attach` fails (e.g., user already has DevTools open on the tab):
  - `chrome_click`, `chrome_hover`, `chrome_scroll` with `ref` fall back to content-script DOM event dispatch and include `method: "dom_fallback"` in the response.
  - `chrome_javascript` falls back to `chrome.scripting.executeScript({ world: 'MAIN' })`.
  - `chrome_screenshot` (visible viewport on active tab) uses `chrome.tabs.captureVisibleTab` without needing debugger at all!

### 5.3 Antigravity Tab Group (`background/tabs.mjs`)

- When `chrome_tabs_create` is called with `inAntigravityGroup !== false` (and user setting `autoGroupTabs` is enabled), the extension groups the newly created tab into a single Chrome tab group titled `"Antigravity"` (color `"purple"` or `"blue"`), reusing the existing group in that window if one already exists.
- Users can collapse, move, or inspect all agent-created tabs at a glance.

---

## 6. Safety & User Experience Architecture

### 6.1 Visual Active-Control Overlay (Shadow DOM)

- Injected lazily on controlled tabs inside `#__antigravity_chrome_overlay__` using an isolated **Shadow DOM** root so page styles cannot break it and overlay styles cannot leak onto the page.
- Viewport frame uses `position: fixed; inset: 0; pointer-events: none; z-index: 2147483647` with a subtle animated indigo/violet glow border.
- Floating bottom-center pill (`pointer-events: auto`) displays:
  - Pulsing dot + `"Antigravity"` + current action label (e.g., `"Clicking 'Sign in'..."`).
  - **Pause** button -> sends `CS_USER_PAUSE` -> immediately pauses automation and detaches debuggers.
  - **Stop** button -> sends `CS_USER_STOP` -> immediately pauses, aborts in-flight actions, detaches debuggers, and removes overlay.
- Click ripple indicator: brief 450ms ring animation at `(x, y)` whenever `chrome_click` executes.
- Auto-hides after `OVERLAY_IDLE_HIDE_MS` (15s) of inactivity on that tab.

### 6.2 Safety Policy Pipeline (`background/safety.mjs`)

Every incoming tool request (except `chrome_status`) passes through this deterministic gate before execution:

1. **Pause / Kill Switch Check**: If `state.paused === true`, reject immediately with `PAUSED_BY_USER`.
2. **Restricted URL Check**: For tab-scoped tools and destination URLs (`chrome_navigate`, `chrome_tabs_create`), check `isRestrictedUrl(url)` -> reject with `RESTRICTED_URL`.
3. **Domain Blocklist Check**: Match tab URL (and target URL for navigation/tab creation) against user's `blockedDomains` array via `findBlockedDomainMatch(url, blockedDomains)` -> reject with `DOMAIN_BLOCKED`.
4. **Sensitive Action Confirmation Gate** (when user enabled `settings.confirmSensitive === true`):
   - Triggers for:
     - `chrome_javascript` (always sensitive).
     - `chrome_type` with `submit: true`.
     - `chrome_key` with `key === "Enter"` on a form control.
     - `chrome_click` on a `<button type="submit">`, `<input type="submit">`, or element whose label matches sensitive submit/destructive keywords (`submit`, `pay`, `purchase`, `checkout`, `delete`, `remove`, `send`, `transfer`, `confirm order`).
     - `chrome_navigate` / `chrome_tabs_create` to a domain not in `settings.trustedDomains`.
   - Emits `confirmation_requested` event to Bridge (which extends the request timeout to `CONFIRMATION_TIMEOUT_MS = 65s`) and displays an interactive Approve / Deny / Trust-Domain card in both the Side Panel and the on-page Shadow DOM overlay.
   - Denying or timing out rejects with `USER_DENIED_ACTION`.

### 6.3 Side Panel & Popup UI

- **Popup** (`extension/popup/`): Quick status badge, Pause/Resume toggle, Open Side Panel button, current-domain quick Block/Unblock button, and last 5 action log entries.
- **Side Panel** (`extension/sidepanel/`): Full live dashboard with:
  - Connection indicator, Pause/Resume & Emergency Stop controls.
  - Pending Confirmation prompt banner (when active).
  - **Activity Log**: Live streaming list of tool calls (timestamp, tool, domain, summary, duration, status badge, expandable JSON params/result, Clear button).
  - **Safety & Settings**: Toggle switches (`confirmSensitive`, `autoGroupTabs`, `showOverlay`), Domain Blocklist editor, Trusted Domains editor, and Bridge Connection settings (Port, Token reveal/update, Reconnect).

---

## 7. Antigravity Plugin Bundle (`plugin/`)

Strictly conforms to Antigravity's plugin specification:

- **Plugin directory & global unique `name`**: `antigravity-chrome`
- **MCP server unique prefixed key**: `antigravity-chrome` (inside `plugin/mcp_config.json`)
- **`plugin/plugin.json`**: Uses **only** supported top-level fields (`name`, `displayName`, `description`, `version`, `logo`, `suggestedPrompts`, `author`). No extraneous top-level keys.
- **`plugin/skills/chrome-control/SKILL.md`**: YAML frontmatter (`name: chrome-control`, third-person `description`) + actionable playbook for reading pages before clicking, handling screenshots/refs, and respecting user pause/blocklist errors.
- **`plugin/rules/AGENTS.md`**: Plain Markdown (no frontmatter), concise always-on rules (< 3 KB) covering user consent, privacy/credential safety, and preferred tool order.
- **`plugin/assets/logo.svg`**: Clean `128x128` transparent SVG with ~10% internal margin and high contrast on both light and dark UI themes.
- **`plugin/README.md`**: Setup, unpacking, and troubleshooting guide for users.

---

## 8. Environment Findings (Local Host Verification)

Verified on this macOS machine during architecture design:
- **Node.js**: `v25.2.1` at `/opt/homebrew/bin/node`
- **npm**: `11.6.2` at `/opt/homebrew/bin/npm`
- **Python**: `Python 3.14.7`
- **jq**: `/usr/bin/jq`
- **Google Chrome**: Present at `/Applications/Google Chrome.app`
- **Language Server RPC (`GetAllPlugins`)**: Localhost HTTP is blocked inside the sandbox (`Port 58473 not allowed for HTTP`); plugin name `antigravity-chrome` was chosen specifically to avoid collision with Marketplace's `chrome-devtools-plugin`.

---

## 9. Recommended Parallel Worker Split

Because `shared/protocol.mjs`, `shared/config.mjs`, `docs/ARCHITECTURE.md`, and `docs/PROTOCOL.md` lock down every contract, the remaining implementation splits cleanly into **4 independent parallel workers** with zero overlapping files:

| Worker | Owned Directory | Deliverables |
| :--- | :--- | :--- |
| **`server`** | `server/` | `ws-server.mjs`, `bridge-daemon.mjs`, `bridge-client.mjs`, `mcp-server.mjs` |
| **`extension`** | `extension/` | `manifest.json`, `shared/protocol.mjs` (synced), `background/*.mjs`, `content/content-script.js`, `popup/*`, `sidepanel/*`, icons |
| **`plugin-scripts`** | `plugin/`, `scripts/` | Full Antigravity plugin bundle (`plugin.json`, `mcp_config.json`, `skills/`, `rules/`, `assets/logo.svg`, `README.md`) + `install.sh`, `uninstall.sh`, `doctor.mjs` |
| **`tests`** | `tests/` | Zero-dep `node:test` suites (`protocol.test.mjs`, `ws-server.test.mjs`, `bridge-e2e.test.mjs`, `plugin-manifest.test.mjs`) verifying protocol sync, RFC 6455 framing/auth, full MCP-to-mock-extension E2E, and manifest compliance |
