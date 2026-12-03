# Antigravity Chrome — Wire Protocol & Interface Contracts

Protocol Version: **`1.0.0`**  
Canonical Definitions: [`shared/protocol.mjs`](../shared/protocol.mjs) and [`shared/config.mjs`](../shared/config.mjs)

All components (`server/`, `extension/`, `scripts/`, `tests/`) MUST adhere strictly to the contracts in this document and import constants/validators from `shared/protocol.mjs` (synced verbatim to `extension/shared/protocol.mjs`).

---

## 1. Error Codes

Every error returned across WebSocket, Unix Socket IPC, and MCP uses the structured error object:

```json
{
  "code": "DOMAIN_BLOCKED",
  "message": "Navigation blocked by user domain blocklist pattern '*.bank.com'.",
  "details": { "pattern": "*.bank.com", "url": "https://portal.bank.com" }
}
```

| Code | Origin | Meaning |
| :--- | :--- | :--- |
| `EXTENSION_NOT_CONNECTED` | Bridge | No authenticated Chrome extension is connected to the bridge. |
| `BRIDGE_UNAVAILABLE` | MCP Server | Failed to connect to or auto-start `bridge-daemon.mjs`. |
| `UNAUTHORIZED` | Bridge | Missing or invalid auth token during WS `hello`. |
| `PAUSED_BY_USER` | Bridge / Ext | Automation is paused/stopped via kill switch. |
| `DOMAIN_BLOCKED` | Extension | Tab URL or destination URL matches user's blocklist. |
| `RESTRICTED_URL` | Extension | Chrome-protected URL (`chrome://`, `chrome-extension://`, `devtools://`, Chrome Web Store, `about:` except `about:blank`). |
| `USER_DENIED_ACTION` | Extension | User clicked Deny or timed out on a sensitive-action confirmation prompt. |
| `TAB_NOT_FOUND` | Extension | Specified `tabId` does not exist or no controllable active tab exists. |
| `ELEMENT_NOT_FOUND` | Extension | `ref_N` is missing/stale/detached or selector matched nothing. |
| `DEBUGGER_ATTACH_FAILED` | Extension | `chrome.debugger.attach` failed and no DOM fallback is available. |
| `INVALID_PARAMS` | MCP / Ext | Tool arguments failed schema or semantic validation. |
| `UNKNOWN_TOOL` | MCP / Ext | Unrecognized tool/action name. |
| `TIMEOUT` | Bridge / Ext | Request, navigation, wait condition, or evaluation timed out. |
| `NAVIGATION_FAILED` | Extension | Tab navigation failed or was aborted. |
| `SCRIPT_ERROR` | Extension | Uncaught exception thrown inside `chrome_javascript`. |
| `EXECUTION_ERROR` | Any | Catch-all unexpected runtime failure. |

---

## 2. MCP Stdio Protocol (`server/mcp-server.mjs`)

- **Transport**: Standard Input/Output, **newline-delimited JSON-RPC 2.0** (one JSON object per `\n`). All diagnostic logs MUST go to `stderr` (`console.error`), NEVER `stdout`.
- **Supported MCP Protocol Versions**: `2025-03-26` (preferred), `2024-11-05`.
- **Methods**:
  1. `initialize`:
     - Request params: `{ protocolVersion, capabilities, clientInfo }`
     - Negotiated version: echo client's `protocolVersion` if in `SUPPORTED_MCP_PROTOCOL_VERSIONS`, else `MCP_PROTOCOL_VERSION` (`2025-03-26`).
     - Result:
       ```json
       {
         "protocolVersion": "2025-03-26",
         "capabilities": { "tools": { "listChanged": false } },
         "serverInfo": { "name": "antigravity-chrome", "version": "0.1.0" }
       }
       ```
  2. `notifications/initialized` (notification — no `id`, no response).
  3. `ping` -> result `{}`.
  4. `tools/list` -> result `{ "tools": getMcpToolList() }`.
  5. `tools/call`:
     - Request params: `{ "name": "<toolName>", "arguments": { ... } }`
     - Steps:
       1. Validate via `validateToolArgs(name, arguments)`. On error, return `formatMcpToolResult(name, { ok: false, error })` (MCP tool-level `isError: true`, NOT JSON-RPC protocol crash, unless `name` is missing/non-string).
       2. If `name === "chrome_status"`: query Bridge `status` IPC command (never fails just because extension is disconnected or paused!).
       3. Otherwise: send IPC `call` to Bridge Daemon and format response with `formatMcpToolResult(name, response)`.
  6. Unknown JSON-RPC method with an `id`: respond with JSON-RPC error `{ code: -32601, message: "Method not found" }`.

### 2.1 MCP Tool Output Formats

All tools return MCP `tools/call` shape `{ content: [...], isError?: boolean }` produced by `formatMcpToolResult()` in `shared/protocol.mjs`.

- **Standard tools** return one `text` content block containing compact JSON (`JSON.stringify` without indentation) of `response.data` to minimize MCP stdio serialization and token overhead.
- **`chrome_screenshot`** returns TWO content blocks (default `format: "jpeg"`, `quality: 75`; explicit `"png"` supported):
  ```json
  {
    "content": [
      {
        "type": "image",
        "data": "<base64-encoded jpeg or png>",
        "mimeType": "image/jpeg"
      },
      {
        "type": "text",
        "text": "{\"tabId\":42,\"url\":\"https://example.com\",\"title\":\"Example Domain\",\"width\":1440,\"height\":900,\"devicePixelRatio\":2,\"fullPage\":false,\"method\":\"captureVisibleTab\"}"
      }
    ]
  }
  ```
- **Errors** set `isError: true` and return one `text` content block with compact JSON:
  ```json
  {
    "isError": true,
    "content": [
      {
        "type": "text",
        "text": "{\"error\":\"PAUSED_BY_USER\",\"message\":\"Antigravity Chrome is currently paused by the user.\"}"
      }
    ]
  }
  ```

---

## 3. MCP Tool Catalog (Input Schemas & Output Contracts)

All exact JSON Schemas live in `TOOLS` inside `shared/protocol.mjs`. Summary of tool outputs returned in `response.data`:

### 3.1 Status & Tabs

| Tool | Key Inputs | `response.data` Shape |
| :--- | :--- | :--- |
| `chrome_status` | `{}` | `{ bridgeConnected: true, bridgePid, port, extensionConnected, extensionId, extensionVersion, paused, controlledGroupId, activeTab: { tabId, title, url } \| null, settings: { confirmSensitive, autoGroupTabs, showOverlay, blockedDomainsCount } }` |
| `chrome_tabs_list` | `{ windowId?, onlyGroup? }` | `{ tabs: [{ tabId, windowId, index, title, url, active, pinned, groupId, inAntigravityGroup, status, audible, muted }], antigravityGroupIds: number[] }` |
| `chrome_tabs_create` | `{ url?, active?, windowId?, inAntigravityGroup?, readPage?, readPageFilter? }` | `{ tabId, windowId, url, title, groupId, inAntigravityGroup, page? }` |
| `chrome_tabs_close` | `{ tabId? , tabIds? }` (at least one) | `{ closedTabIds: number[] }` |
| `chrome_tabs_focus` | `{ tabId, focusWindow? }` | `{ tabId, windowId, title, url }` |

### 3.2 Navigation

| Tool | Key Inputs | `response.data` Shape |
| :--- | :--- | :--- |
| `chrome_navigate` | `{ tabId?, action?: "url"\|"back"\|"forward"\|"reload", url?, waitUntil?: "domcontentloaded"\|"load"\|"none", timeoutMs?, readPage?, readPageFilter? }` | `{ tabId, action, url, title, status, page? }` |

Notes:
- If `url` is supplied and `action` is omitted, `action` defaults to `"url"`.
- `waitUntil` defaults to `"domcontentloaded"` for fast navigation without blocking on slow third-party ads/trackers.
- When `readPage: true` is set on `chrome_tabs_create` or `chrome_navigate`, the extension waits for `domcontentloaded` (if not already satisfied) and attaches the `chrome_read_page` snapshot (filtered by `readPageFilter`, default `"interactive"`) under `response.data.page` in the same round-trip.
- Only `http://`, `https://`, and `about:blank` are permitted for `url`.

### 3.3 Page Perception

| Tool | Key Inputs | `response.data` Shape |
| :--- | :--- | :--- |
| `chrome_read_page` | `{ tabId?, filter?: "interactive"\|"all", depth?, refId?, maxChars?, viewportOnly?, includeFrames?, includeShadowDom? }` | `{ tabId, url, title, viewport: { width, height, scrollX, scrollY, devicePixelRatio }, totalElements, truncated, tree: string, elements: [{ ref, role, tag, name, value?, href?, type?, states?, rect: { x, y, width, height, cx, cy }, frameId? }], frames? }` |
| `chrome_get_page_text` | `{ tabId?, selector?, maxChars? }` | `{ tabId, url, title, charCount, truncated, text: string }` |
| `chrome_find` | `{ tabId?, query?, role?, selector?, visibleOnly?, limit?, includeFrames?, includeShadowDom? }` | `{ tabId, url, count, matches: [{ ref, role, tag, name, text, value?, href?, states?, rect: { x, y, width, height, cx, cy }, frameId? }] }` |
| `chrome_screenshot` | `{ tabId?, format?: "jpeg"\|"png", quality?, fullPage?, clip?, annotate?, ref?, padding? }` | `{ base64, mimeType, tabId, url, title, width, height, devicePixelRatio, fullPage, method: "captureVisibleTab"\|"cdp", annotations?: [{ ref, role, name, rect }] }` |

Notes on Shadow DOM & Iframe Refs:
- Open `el.shadowRoot` trees are traversed recursively when `includeShadowDom !== false` (default `true`), skipping `#__antigravity_chrome_overlay__`.
- Top-frame elements use `ref_1..ref_N`; subframe elements (when `includeFrames !== false`, default `true`) use frame-scoped refs `f<frameId>_ref_<N>` parsed via `parseFrameRef()`.

Notes on `chrome_screenshot`:
- `format` defaults to `"jpeg"` with `quality: 75` for fast, low-payload transfers; pass `format: "png"` explicitly when lossless capture is needed.
- `annotate: true` temporarily overlays Set-of-Mark numbered `ref_N` badges via `CS_ANNOTATE_SHOW`, captures the image, always cleans up via `CS_ANNOTATE_HIDE` in `finally`, and includes `annotations` in the metadata text block alongside the MCP `image` block.
- `ref` (with optional `padding`, 0..200, default 8) crops the capture around the resolved element bounding box via CDP `Page.captureScreenshot({ clip })`.

Notes on `chrome_read_page.tree`:
- Compact indented lines for fast LLM scanning, e.g.:
  ```text
  [ref_1] link "Home" href="/" (x=24, y=18, 52x24)
  [ref_2] textbox "Search" value="" placeholder="Search docs..." (x=210, y=14, 320x32)
  [ref_3] button "Submit" [disabled] (x=540, y=14, 80x32)
  ```

### 3.4 Trusted Interaction

| Tool | Key Inputs | `response.data` Shape |
| :--- | :--- | :--- |
| `chrome_click` | `{ tabId?, ref?, x?, y?, button?, clickCount?, modifiers? }` | `{ tabId, x, y, ref?, button, clickCount, method: "cdp"\|"dom_fallback", target?: { tag, role, name } }` |
| `chrome_hover` | `{ tabId?, ref?, x?, y? }` | `{ tabId, x, y, ref?, method: "cdp"\|"dom_fallback" }` |
| `chrome_type` | `{ tabId?, text, ref?, clear?, submit?, delayMs? }` | `{ tabId, ref?, length, cleared, submitted, method: "cdp"\|"dom_fallback" }` |
| `chrome_key` | `{ tabId?, key, modifiers?, repeat? }` | `{ tabId, key, modifiers, repeat, method: "cdp" }` |
| `chrome_scroll` | `{ tabId?, direction?, amount?, deltaX?, deltaY?, to?, ref?, intoView?, x?, y? }` | `{ tabId, scrollX, scrollY, scrollWidth, scrollHeight, method: "cdp"\|"dom_fallback" }` |
| `chrome_form_input` | `{ tabId?, ref, value }` | `{ tabId, ref, tag, type?, value, checked? }` |
| `chrome_wait` | `{ tabId?, ms?, selector?, text?, textGone?, urlIncludes?, timeoutMs? }` | `{ tabId, matched: true, condition, elapsedMs, url }` |

### 3.5 Diagnostics & JavaScript

| Tool | Key Inputs | `response.data` Shape |
| :--- | :--- | :--- |
| `chrome_javascript` | `{ tabId?, code, awaitPromise?, timeoutMs? }` | `{ tabId, result: <JSON-serializable value>, type: string, method: "cdp"\|"scripting_fallback" }` |
| `chrome_read_console` | `{ tabId?, level?, onlyErrors?, pattern?, limit?, clear? }` | `{ tabId, debuggerAttached, totalBuffered, count, entries: [{ ts, level, text, args?, source?, line?, url? }] }` |
| `chrome_read_network` | `{ tabId?, urlPattern?, method?, statusMin?, statusMax?, failedOnly?, limit?, clear?, includeBody?, maxBodyChars? }` | `{ tabId, debuggerAttached, totalBuffered, count, entries: [{ requestId, ts, method, url, resourceType, status?, statusText?, mimeType?, failed?, errorText?, durationMs?, requestHeaders?, responseHeaders?, body?, bodyTruncated?, bodySkipped? }] }` |

Notes on `chrome_read_network`:
- When `includeBody: true`, fetches text-like response bodies (`json`, `text/*`, `xml`, `javascript`, `x-www-form-urlencoded`) via CDP `Network.getResponseBody`, truncating to `maxBodyChars` (64..65536, default 4096, setting `bodyTruncated: true`), skipping binary payloads (`bodySkipped: "binary"`), and handling evicted buffers gracefully (`bodySkipped: "unavailable"`).

Notes on `chrome_javascript`:
- Prefer CDP `Runtime.evaluate({ expression, awaitPromise, returnByValue: true })`.
- If `code` contains top-level `return` or `await` statements that fail expression parsing, wrap in `(async () => {\n${code}\n})()`.
- Non-serializable results (e.g., DOM nodes, functions, `undefined`) must degrade gracefully to `{ result: null, type: "<remoteType>", description: "<remoteDescription>" }` rather than crashing JSON serialization.

### 3.6 Batching

| Tool | Key Inputs | `response.data` Shape |
| :--- | :--- | :--- |
| `chrome_batch` | `{ tabId?, stopOnError?: boolean, steps: [{ action, params?, continueOnError? }] }` (1..20 steps) | `{ tabId?, totalSteps, completedSteps, stoppedOnError, durationMs, results: [{ index, action, ok, data?, error?, durationMs }] }` |

Notes on `chrome_batch`:
- Executes 1 to 20 browser tool actions sequentially inside the Chrome extension in a single MCP/IPC/WebSocket round-trip, applying all safety checks (pause, restricted URLs, blocklist, sensitive-action confirmation) per step.
- Disallows nested `chrome_batch`, `chrome_status`, and `chrome_session_replay` inside `steps`; `validateToolArgs()` validates every step's `action` and `params` upfront.
- Top-level `tabId` (if supplied) is inherited by steps whose `params` omit `tabId` (for tools that accept `tabId`).
- When `stopOnError !== false` (default `true`), execution stops on the first failed step unless that individual step sets `continueOnError: true`.
- `DEBUGGER_IDLE_DETACH_MS` is `300000` ms (5 minutes) to avoid repeated `chrome.debugger.attach` penalties across active sessions.

### 3.7 Files, Downloads, Advanced Interaction & Emulation

| Tool | Key Inputs | `response.data` Shape |
| :--- | :--- | :--- |
| `chrome_upload_file` | `{ tabId?, ref?, selector?, files: string[] (1..20) }` (requires `ref` or `selector`; `sensitive: true`) | `{ tabId, ref?, selector?, fileCount, files: string[] }` |
| `chrome_downloads` | `{ action?: "list"\|"wait", query?, state?: "in_progress"\|"interrupted"\|"complete", limit? (1..100), timeoutMs? (1000..120000) }` | `{ action, count?, downloads?: [{ id, filename, url, state, bytesReceived, totalBytes, mime, startTime, endTime?, error? }], download? }` |
| `chrome_drag` | `{ tabId?, fromRef?, fromX?, fromY?, toRef?, toX?, toY?, steps? (1..50), button?: "left"\|"right"\|"middle" }` | `{ tabId, from: { x, y, ref? }, to: { x, y, ref? }, steps, button, method: "cdp" }` |
| `chrome_handle_dialog` | `{ tabId?, accept: boolean, promptText? }` (`sensitive: "conditional"`) | `{ tabId, handled: true, accept, dialog?: { type, message, url, defaultPrompt? } }` |
| `chrome_emulate` | `{ tabId?, preset?: "desktop"\|"mobile"\|"tablet"\|"reset", width? (100..4096), height? (100..4096), deviceScaleFactor? (0.5..4), mobile?, userAgent?, colorScheme?: "light"\|"dark"\|"no-preference" }` | `{ tabId, reset?: boolean, width?, height?, deviceScaleFactor?, mobile?, userAgent?, colorScheme? }` |

### 3.8 Session Replay & Browser Data

| Tool | Key Inputs | `response.data` Shape |
| :--- | :--- | :--- |
| `chrome_session_replay` | `{ action: "start"\|"stop"\|"status"\|"export"\|"clear", captureThumbnails?, format?: "html"\|"json", maxFrames? (1..200) }` | `status/start/stop/clear`: `{ recording, frameCount, startedAt, captureThumbnails, maxFrames }`; `export`: `{ format, frameCount, filename?, html?, frames? }` |
| `chrome_history_search` | `{ query? (default ""), maxResults? (1..100, default 20), startTime?, endTime? }` | `{ query, count, items: [{ id, url, title, lastVisitTime, visitCount, typedCount }] }` |
| `chrome_bookmarks_search` | `{ query (required, minLength 1), maxResults? (1..100, default 20) }` | `{ query, count, items: [{ id, title, url, parentId?, dateAdded? }] }` |

---

## 4. Bridge <-> Extension WebSocket Protocol (`ws://127.0.0.1:<port>/ws`)

### 4.1 Connection & Authentication Handshake

1. Extension opens WebSocket to `ws://127.0.0.1:<port>/ws`.
2. Bridge verifies during HTTP `Upgrade`:
   - `req.url === "/ws"` (ignoring nothing; query parameters not used for auth).
   - `isValidChromeExtensionOrigin(req.headers.origin)` is `true` (`/^chrome-extension:\/\/[a-p]{32}$/`). Otherwise returns `HTTP/1.1 403 Forbidden`.
3. Within **5 seconds** (`AUTH_TIMEOUT_MS`), extension sends `hello`:
   ```json
   {
     "type": "hello",
     "protocolVersion": "1.0.0",
     "token": "<64-hex-token>",
     "extensionId": "abcdefghijklmnopqrstuvwxyzabcdef",
     "extensionVersion": "0.1.0",
     "paused": false,
     "capabilities": {
       "debugger": true,
       "sidePanel": true,
       "tabGroups": true
     },
     "settings": {
       "confirmSensitive": false,
       "autoGroupTabs": true,
       "showOverlay": true,
       "blockedDomainsCount": 0
     }
   }
   ```
4. Bridge verifies `timingSafeTokenEqual(msg.token, config.token)`.
   - Invalid token -> close WS with code `4001` (`Unauthorized`).
   - Valid token -> close any previously active extension socket with `4002` (`Replaced`), store extension metadata/state, and reply with `hello_ack`:
     ```json
     {
       "type": "hello_ack",
       "protocolVersion": "1.0.0",
       "serverPid": 12345,
       "heartbeatIntervalMs": 20000
     }
     ```

### 4.2 Heartbeat (MV3 Keepalive)

- **Extension -> Bridge** (every `20000 ms`):
  ```json
  { "type": "ping", "ts": 1733000000000 }
  ```
- **Bridge -> Extension** (immediate):
  ```json
  { "type": "pong", "ts": 1733000000000, "serverTs": 1733000000002 }
  ```

### 4.3 Request / Response Frames

- **Bridge -> Extension** (`request`):
  ```json
  {
    "type": "request",
    "id": "req_1_1733000000000",
    "action": "chrome_click",
    "params": { "ref": "ref_3", "button": "left" },
    "timeoutMs": 30000,
    "clientId": "mcp_1"
  }
  ```
- **Extension -> Bridge** (`response` — success):
  ```json
  {
    "type": "response",
    "id": "req_1_1733000000000",
    "ok": true,
    "data": { "tabId": 42, "x": 580, "y": 30, "method": "cdp" },
    "durationMs": 48
  }
  ```
- **Extension -> Bridge** (`response` — error):
  ```json
  {
    "type": "response",
    "id": "req_1_1733000000000",
    "ok": false,
    "error": {
      "code": "ELEMENT_NOT_FOUND",
      "message": "Element ref_3 no longer exists on the page."
    },
    "durationMs": 12
  }
  ```
- **Bridge -> Extension** (`cancel`, e.g., when MCP client disconnects or times out):
  ```json
  {
    "type": "cancel",
    "id": "req_1_1733000000000",
    "reason": "timeout"
  }
  ```

### 4.4 Asynchronous Extension Events (`Extension -> Bridge`)

```json
{
  "type": "event",
  "event": "state_update",
  "payload": {
    "paused": true,
    "controlledGroupId": 7,
    "activeTab": { "tabId": 42, "title": "Docs", "url": "https://example.com" },
    "settings": {
      "confirmSensitive": true,
      "autoGroupTabs": true,
      "showOverlay": true,
      "blockedDomainsCount": 3
    }
  }
}
```

- When `event === "state_update"` sets `paused: true`, Bridge updates its cached `paused` flag AND rejects any pending requests with `PAUSED_BY_USER` (unless the extension already responded).
- When `event === "confirmation_requested"`:
  ```json
  {
    "type": "event",
    "event": "confirmation_requested",
    "payload": {
      "requestId": "req_1_1733000000000",
      "action": "chrome_javascript",
      "summary": "Run JavaScript on example.com",
      "domain": "example.com",
      "expiresAt": 1733000060000
    }
  }
  ```
  Bridge extends the pending timeout for `requestId` to at least `CONFIRMATION_TIMEOUT_MS` (65,000 ms) so the user has a full 60 seconds to click Approve or Deny!
- When `event === "confirmation_resolved"`:
  ```json
  {
    "type": "event",
    "event": "confirmation_resolved",
    "payload": {
      "requestId": "req_1_1733000000000",
      "approved": true
    }
  }
  ```

---

## 5. MCP Client <-> Bridge Daemon Unix Socket Protocol (NDJSON)

Socket path: `~/.antigravity-chrome/bridge.sock` (or `ANTIGRAVITY_CHROME_SOCKET`), permissions `0600`.  
Every message is a single line of UTF-8 JSON ending in `\n`.

### 5.1 Registration

- **Client -> Bridge**:
  ```json
  { "type": "register", "pid": 54321, "clientName": "antigravity-mcp", "protocolVersion": "1.0.0" }
  ```
- **Bridge -> Client**:
  ```json
  { "type": "registered", "clientId": "mcp_1", "bridgePid": 12345, "protocolVersion": "1.0.0" }
  ```

### 5.2 Status Query (`chrome_status`)

- **Client -> Bridge**:
  ```json
  { "type": "status", "id": "c_1" }
  ```
- **Bridge -> Client**:
  ```json
  {
    "type": "status_result",
    "id": "c_1",
    "ok": true,
    "data": {
      "bridgeConnected": true,
      "bridgePid": 12345,
      "port": 18792,
      "extensionConnected": true,
      "extensionId": "abcdefghijklmnopqrstuvwxyzabcdef",
      "extensionVersion": "0.1.0",
      "paused": false,
      "controlledGroupId": null,
      "activeTab": null,
      "settings": {
        "confirmSensitive": false,
        "autoGroupTabs": true,
        "showOverlay": true,
        "blockedDomainsCount": 0
      }
    }
  }
  ```

### 5.3 Action Invocation

- **Client -> Bridge**:
  ```json
  {
    "type": "call",
    "id": "c_2",
    "action": "chrome_read_page",
    "params": { "filter": "interactive" },
    "timeoutMs": 30000
  }
  ```
- **Bridge -> Client** (success or error):
  ```json
  {
    "type": "result",
    "id": "c_2",
    "ok": true,
    "data": { "...": "..." }
  }
  ```
  or
  ```json
  {
    "type": "result",
    "id": "c_2",
    "ok": false,
    "error": { "code": "EXTENSION_NOT_CONNECTED", "message": "..." }
  }
  ```
- **Client -> Bridge** (`cancel`):
  ```json
  { "type": "cancel", "id": "c_2" }
  ```
- **Client -> Bridge** (`ping`) -> **Bridge -> Client** (`pong`):
  ```json
  { "type": "ping", "id": "p_1" }
  { "type": "pong", "id": "p_1" }
  ```

---

## 6. Chrome Extension Internal Message Passing

All message types are enumerated in `EXT_MSG_TYPES` inside `shared/protocol.mjs`.

### 6.1 Service Worker <-> Content Script (`chrome.tabs.sendMessage` / `chrome.runtime.onMessage`)

Before sending a command to a tab's content script, the service worker pings `CS_PING`. If no listener responds (e.g., tab was open before extension installed/reloaded), the service worker injects `content/content-script.js` programmatically via `chrome.scripting.executeScript` and retries once!

| Type | Direction | Payload -> Response |
| :--- | :--- | :--- |
| `cs_ping` | SW -> CS | `{}` -> `{ ok: true, ready: true }` |
| `cs_read_page` | SW -> CS | `{ filter, depth, refId, maxChars, viewportOnly, includeShadowDom }` -> `{ ok: true, data }` |
| `cs_get_page_text` | SW -> CS | `{ selector, maxChars, includeShadowDom }` -> `{ ok: true, data }` |
| `cs_find` | SW -> CS | `{ query, role, selector, visibleOnly, limit, includeShadowDom }` -> `{ ok: true, data }` |
| `cs_resolve_ref` | SW -> CS | `{ ref, scrollIntoView: true }` -> `{ ok: true, data: { cx, cy, rect, tag, role, name, isSubmit, isSensitiveControl } }` |
| `cs_dom_click` | SW -> CS | `{ ref?, x?, y?, button, clickCount }` -> `{ ok: true, data }` |
| `cs_dom_hover` | SW -> CS | `{ ref?, x?, y? }` -> `{ ok: true, data }` |
| `cs_dom_scroll` | SW -> CS | `{ direction?, amount?, deltaX?, deltaY?, to?, ref?, intoView? }` -> `{ ok: true, data }` |
| `cs_form_input` | SW -> CS | `{ ref, value }` -> `{ ok: true, data }` |
| `cs_wait` | SW -> CS | `{ selector?, text?, textGone?, timeoutMs }` -> `{ ok: true, data }` |
| `cs_overlay_update` | SW -> CS | `{ visible, active, paused, actionLabel }` -> `{ ok: true }` |
| `cs_show_click_ripple` | SW -> CS | `{ x, y }` -> `{ ok: true }` |
| `cs_confirm_prompt` | SW -> CS | `{ requestId, action, summary, domain, timeoutMs }` -> `{ ok: true }` |
| `cs_confirm_dismiss` | SW -> CS | `{ requestId }` -> `{ ok: true }` |
| `cs_annotate_show` | SW -> CS | `{}` -> `{ ok: true, data: { annotations: [{ ref, role, name, rect }] } }` |
| `cs_annotate_hide` | SW -> CS | `{}` -> `{ ok: true }` |
| `cs_frame_offset` | SW -> CS | `{ frameUrl?, frameName? }` -> `{ ok: true, data: { x, y, width, height } }` |
| `cs_user_pause` | CS -> SW | `{}` -> triggers Pause |
| `cs_user_stop` | CS -> SW | `{}` -> triggers Emergency Stop |
| `cs_confirm_response` | CS -> SW | `{ requestId, approved, trustDomain? }` -> resolves pending confirmation |

### 6.2 Popup & Side Panel <-> Service Worker (`chrome.runtime.sendMessage` / `chrome.runtime.connect`)

UI pages open a long-lived port (`chrome.runtime.connect({ name: 'ui' })`) to receive real-time `UI_STATE_PUSH` snapshots whenever connection status, pause state, pending confirmations, settings, replay state, pending native dialogs, or action logs change, AND can send request/response messages via `chrome.runtime.sendMessage`:

| Type | Direction | Payload |
| :--- | :--- | :--- |
| `ui_get_state` | UI -> SW | `{}` -> returns full UI snapshot (`connectionStatus`, `paused`, `settings`, `blockedDomains`, `trustedDomains`, `pendingConfirmations`, `actionLog`, `replay`, `pendingDialog`, `configSource`, `port`, `hasToken`, `lastError`) |
| `ui_set_paused` | UI -> SW | `{ paused: boolean }` |
| `ui_emergency_stop` | UI -> SW | `{}` (sets `paused: true`, aborts in-flight requests, detaches all debuggers, hides overlays) |
| `ui_update_settings` | UI -> SW | `{ confirmSensitive?, autoGroupTabs?, showOverlay? }` |
| `ui_update_connection` | UI -> SW | `{ port?, token?, useLocalConfig? }` |
| `ui_reconnect` | UI -> SW | `{}` |
| `ui_clear_logs` | UI -> SW | `{}` |
| `ui_confirm_decision` | UI -> SW | `{ requestId, approved: boolean, trustDomain?: boolean }` |
| `ui_block_domain` | UI -> SW | `{ pattern: string }` |
| `ui_unblock_domain` | UI -> SW | `{ pattern: string }` |
| `ui_replay_action` | UI -> SW | `{ action: "start"\|"stop"\|"status"\|"export"\|"clear", captureThumbnails?, format?, maxFrames? }` |
| `ui_state_push` | SW -> UI (port) | Full UI snapshot |

---

## 7. Local Configuration Files & Environment Overrides

### `~/.antigravity-chrome/config.json` (mode `0600`)
```json
{
  "port": 18792,
  "token": "<64-hex-characters>",
  "createdAt": "2026-12-01T20:51:00.000Z",
  "updatedAt": "2026-12-01T20:51:00.000Z"
}
```

### `extension/config.local.json` (mode `0600`, gitignored, provisioned by `scripts/install.sh`)
```json
{
  "port": 18792,
  "token": "<64-hex-characters>",
  "provisionedAt": "2026-12-01T20:51:00.000Z"
}
```

### Environment Variable Overrides (for isolated tests & custom deployments)
| Variable | Purpose | Default |
| :--- | :--- | :--- |
| `ANTIGRAVITY_CHROME_DIR` | Runtime directory for `config.json`, `bridge.sock`, `bridge.pid`, `bridge.log` | `~/.antigravity-chrome` |
| `ANTIGRAVITY_CHROME_PORT` | Loopback WS/HTTP port (`0` selects ephemeral port for tests) | `config.json` or `18792` |
| `ANTIGRAVITY_CHROME_TOKEN` | Auth token override | `config.json` |
| `ANTIGRAVITY_CHROME_SOCKET` | Explicit Unix socket path (keep <= 103 bytes on macOS) | `<dir>/bridge.sock` |
| `ANTIGRAVITY_CHROME_IDLE_TIMEOUT_MS` | Bridge auto-exit delay with 0 MCP clients (`0` = disabled) | `600000` (10m) |
| `ANTIGRAVITY_CHROME_LOG_LEVEL` | `debug \| info \| warn \| error` | `info` |
