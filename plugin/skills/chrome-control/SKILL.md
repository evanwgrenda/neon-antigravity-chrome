---
name: chrome-control
description: >-
  Workflow playbook for inspecting, navigating, interacting with, and debugging the
  user's real, live Google Chrome browser through all 29 antigravity-chrome MCP tools.
  Use when the user asks to view or interact with open Chrome tabs, pierce Shadow DOM
  or iframes, capture annotated or element-cropped screenshots, upload/download files,
  drag-and-drop, handle native dialogs, emulate mobile viewports, inspect console or
  network response bodies, record session replays, or search Chrome history and bookmarks.
---

# Live Google Chrome Control (`antigravity-chrome`)

Use the **29** `antigravity-chrome` MCP tools to inspect and control the user's live Google Chrome session safely and with minimal latency.

## 1. Session Preflight (`chrome_status`)

Always begin a Chrome task by calling `chrome_status`:

- Confirm `bridgeConnected: true`, `extensionConnected: true`, and `paused: false`.
- Inspect `activeTab`, `pendingDialog` (if a native `alert`/`confirm`/`prompt` is blocking a tab), and `settings` (`confirmSensitive`, `autoGroupTabs`, `showOverlay`, `blockedDomainsCount`).
- If `extensionConnected` is `false`, do not invoke tab/page tools yet — guide the user using Section 10.

## 2. Tabs & Fast Navigation

Manage open tabs without disrupting the user's workspace, and collapse open/navigate + read into a single round-trip whenever you plan to inspect the loaded page:

- `chrome_tabs_list({ windowId?, onlyGroup? })`: List open tabs with `tabId`, `title`, `url`, `active`, `groupId`, and `inAntigravityGroup`. Pass `onlyGroup: true` to view only tabs in the Antigravity tab group.
- `chrome_tabs_create({ url?, active?, windowId?, inAntigravityGroup?, readPage?, readPageFilter? })`: Open a new `http://` or `https://` tab (grouped under the purple **Antigravity** tab group by default). Set `readPage: true` (with optional `readPageFilter: "interactive" | "all"`, default `"interactive"`) to wait for `domcontentloaded` and return the page snapshot under `page` in one round-trip.
- `chrome_tabs_focus({ tabId, focusWindow? })`: Activate a specific tab before visual capture or when switching context.
- `chrome_tabs_close({ tabId? | tabIds? })`: Close tabs you created once they are no longer needed; never close the user's unrelated tabs unless requested.
- `chrome_navigate({ tabId?, action?, url?, waitUntil?, timeoutMs?, readPage?, readPageFilter? })`: Navigate (`action: "url"` with `http://`/`https://`/`about:blank`, or `"back"`, `"forward"`, `"reload"`).
  - **`waitUntil` defaults to `"domcontentloaded"`** so navigation does not block on slow ads, analytics, or third-party scripts (pass `"load"` only when full asset load is required, or `"none"` when pairing with `chrome_wait`).
  - Set `readPage: true` (and optional `readPageFilter`) to receive the interactive `ref_N` tree under `page` immediately upon navigation completion in 1 call.

## 3. Page Perception, Shadow DOM, Iframes & Screenshots

Always perceive the page before interacting so clicks and typing target real, current elements:

1. `chrome_read_page({ tabId?, filter?, depth?, refId?, maxChars?, viewportOnly?, includeFrames?, includeShadowDom? })`:
   - Returns a compact indented accessibility/DOM tree (`tree`), structured `elements` list with stable `ref_1..ref_N` IDs, roles, names, states, and viewport bounding boxes (`rect: { x, y, width, height, cx, cy }`).
   - Start with the default `filter: "interactive"` for fast scanning; use `filter: "all"` for headings, landmarks, or static text, or pass `refId` to zoom into a subtree.
   - **Shadow DOM & Iframe refs**: Both `includeShadowDom` and `includeFrames` default to `true`. Open `el.shadowRoot` trees are traversed automatically (skipping the extension's own overlay). Top-frame elements receive `ref_1..ref_N`; accessible iframe elements receive frame-scoped refs **`f<frameId>_ref_<N>`** (with `frameId` and `frames` metadata). Pass any `f<frameId>_ref_<N>` directly into `chrome_click`, `chrome_hover`, `chrome_type`, `chrome_form_input`, `chrome_drag`, `chrome_upload_file`, or `chrome_screenshot({ ref })` — coordinates are automatically translated to top-level viewport space. Set `includeFrames: false` or `includeShadowDom: false` if you want to restrict traversal to the top document only.
   - **On large SPAs (LinkedIn, social feeds, dashboards, long docs), pass `viewportOnly: true`** to restrict traversal to elements intersecting the current viewport for faster reads and smaller payloads.
2. `chrome_find({ tabId?, query?, role?, selector?, visibleOnly?, limit?, includeFrames?, includeShadowDom? })`:
   - Fast targeted search by visible text/label (`query`), ARIA role/tag (`role`), or CSS `selector` across top document, open Shadow DOM, and accessible subframes. Returns matching `ref_N` / `f<frameId>_ref_<N>` IDs and rects directly.
3. `chrome_get_page_text({ tabId?, selector?, maxChars? })`:
   - Extracts clean human-readable text (scripts, styles, and hidden chrome stripped; pierces open Shadow DOM). Ideal for summarizing articles, docs, or scoped containers via `selector`.
4. `chrome_screenshot({ tabId?, format?, quality?, fullPage?, clip?, annotate?, ref?, padding? })`:
   - Returns a native MCP image block plus compact viewport metadata (`tabId`, `url`, `title`, `width`, `height`, `devicePixelRatio`, `method`, and `annotations` when annotated).
   - **Defaults to fast `format: "jpeg"` with `quality: 75`** for low-latency transfer; pass `format: "png"` only when pixel-perfect lossless output is explicitly needed.
   - **Set-of-Mark annotated screenshots (`annotate: true`)**: Temporarily draws crisp high-contrast numbered `ref_N` badges over visible interactive controls in the Shadow DOM overlay, captures the screenshot, always hides the badges cleanly afterward, and returns the matching `annotations: [{ ref, role, name, rect }]` list in the metadata block. Use this on icon-heavy toolbars, visual builders, or unlabeled buttons where text trees alone are ambiguous.
   - **Element-cropped screenshots (`ref: "ref_N"`, optional `padding`, 0–200 px, default 8)**: Resolves the target element (including iframe refs `f<frameId>_ref_<N>`) and captures just that padded bounding box via CDP `Page.captureScreenshot({ clip })` — ideal for inspecting a specific chart, card, or component.
   - Visible viewport screenshots of the active tab use `chrome.tabs.captureVisibleTab` (no debugger banner); `fullPage: true`, `clip`, `ref`, or background tabs use CDP.

## 4. Trusted Interaction & Drag-and-Drop

Prefer `ref` IDs (`ref_N` or `f<frameId>_ref_<N>`) from `chrome_read_page` / `chrome_find` or direct `text` / `selector` targeting for single-hop low-latency interactions (default `method: "auto"` uses instant single-hop DOM dispatch without cold debugger attach when possible; pass `method: "cdp"` only when trusted hardware-level coordinates are required). Pass `readPage: true` on `chrome_click`, `chrome_type`, `chrome_hover`, or `chrome_form_input` to get the updated `page` snapshot in the same round-trip:

- `chrome_click({ tabId?, ref?, text?, selector?, x?, y?, method?, button?, clickCount?, modifiers?, readPage?, readPageFilter? })`: Click by `ref`, visible `text` (no prior `read_page` needed!), CSS `selector`, or `(x, y)` coordinates. Single left clicks use fast 1-hop DOM dispatch by default.
- `chrome_hover({ tabId?, ref?, text?, selector?, x?, y?, method?, readPage?, readPageFilter? })`: Trigger hover menus, dropdowns, and tooltips by `ref`, `text`, `selector`, or coordinates (pair with `readPage: true` to inspect newly revealed menus in 1 turn).
- `chrome_form_input({ tabId?, ref?, selector?, value, readPage?, readPageFilter? })`: Set inputs, textareas, selects, checkboxes/radios, and contenteditable controls by `ref` or `selector` cleanly with React/Vue-compatible `input` and `change` events.
- `chrome_type({ tabId?, text, ref?, selector?, method?, clear?, submit?, delayMs?, readPage?, readPageFilter? })`: Types into the focused element, `ref`, or `selector`. Zero-delay instant typing uses single-hop DOM input by default; set `delayMs > 0` or `method: "cdp"` for per-keystroke CDP events.
- `chrome_key({ tabId?, key, modifiers?, repeat? })`: Send DOM key presses or shortcuts (e.g., `"Enter"`, `"Escape"`, `"Tab"`, `"ArrowDown"`, or `key: "k"` with `modifiers: ["Meta"]`).
- `chrome_scroll({ tabId?, direction?, amount?, deltaX?, deltaY?, to?, ref?, intoView?, x?, y? })`: Scroll by direction (`"up"|"down"|"left"|"right"`), pixel deltas, jump `to: "top"|"bottom"`, or scroll a `ref` with `intoView: true`.
- `chrome_drag({ tabId?, fromRef?, fromX?, fromY?, toRef?, toX?, toY?, steps?, button? })`: Smooth trusted CDP pointer drag-and-drop for Kanban cards, sortable lists, sliders, and canvas controls. Specify a source (`fromRef` or `fromX`+`fromY`) and target (`toRef` or `toX`+`toY`); `steps` (1–50, default 10) controls intermediate move interpolation and `button` defaults to `"left"`.
- `chrome_wait({ tabId?, ms?, selector?, text?, textGone?, urlIncludes?, timeoutMs? })`: Wait deterministically for UI transitions (`selector`, `text`, `textGone`, or `urlIncludes`) instead of guessing fixed `ms` sleeps whenever possible.

## 5. Files, Downloads, Native Dialogs & Device Emulation

- `chrome_upload_file({ tabId?, ref?, selector?, files })`: Attach 1–20 absolute local file paths to an `<input type="file">` via CDP `DOM.setFileInputFiles`. Provide `ref` (including iframe refs) or CSS `selector`.
  - **Safety**: Marked `sensitive: true` — always confirm the exact file path(s) and destination site with the user before calling; triggers the extension confirmation prompt when `confirmSensitive` is enabled.
- `chrome_downloads({ action?, query?, state?, limit?, timeoutMs? })`:
  - `action: "list"` (default): List recent Chrome downloads (filterable by substring `query`, `state`: `"in_progress"|"interrupted"|"complete"`, `limit` 1–100 default 20) returning `id`, `filename`, `url`, `state`, `bytesReceived`, `totalBytes`, `mime`, `startTime`, `endTime`, `error`.
  - `action: "wait"`: Trigger a download click first (or pair inside a flow), then call `chrome_downloads({ action: "wait", query?, timeoutMs? })` (timeout 1,000–120,000 ms, default 30,000 ms) to block until the matching download finishes or fails.
- `chrome_handle_dialog({ tabId?, accept, promptText? })`: Accept (`accept: true`) or dismiss (`accept: false`) an open native JavaScript `alert()`, `confirm()`, `prompt()`, or `beforeunload` dialog via CDP `Page.handleJavaScriptDialog` (pass `promptText` for `prompt()`). Check `chrome_status` (or the extension UI banner) for `pendingDialog` details; always confirm with the user before accepting destructive `confirm()` / `beforeunload` dialogs.
- `chrome_emulate({ tabId?, preset?, width?, height?, deviceScaleFactor?, mobile?, userAgent?, colorScheme? })`: Test responsive layouts, touch viewports, custom user agents, and light/dark mode (`colorScheme: "light" | "dark" | "no-preference"`):
  - Built-in presets: `"mobile"` (390x844, DPR 3, touch/mobile), `"tablet"` (820x1180, DPR 2, touch/mobile), `"desktop"` (1440x900, DPR 1), and **`"reset"`** (clears all device metrics, UA, and media overrides — always reset when done).

## 6. Fast Multi-Step Batching (`chrome_batch`)

Whenever you already know the `ref_N` targets or have a deterministic sequence of UI actions, **prefer `chrome_batch` over separate tool calls** to execute 1–20 steps inside Chrome in a single MCP/IPC/WebSocket round-trip:

- `chrome_batch({ tabId?, stopOnError?, steps: [{ action, params?, continueOnError? }] })`
  - **`tabId`** (optional): Inherited by every step whose tool accepts `tabId` and omits it in `params`.
  - **`stopOnError`** (default `true`): Stops at the first failed step unless that step sets `continueOnError: true`.
  - **Safety**: Every step still passes through the extension's full safety pipeline (pause, restricted URLs, domain blocklist, sensitive-action confirmation).
  - **Disallowed inside `steps`**: Nested `chrome_batch`, `chrome_status`, and `chrome_session_replay`.
  - Returns `{ tabId?, totalSteps, completedSteps, stoppedOnError, durationMs, results: [{ index, action, ok, data?, error?, durationMs }] }`.

Example — fill a search box, submit, wait for results, and read the visible viewport in 1 call:

```json
{
  "tabId": 42,
  "steps": [
    { "action": "chrome_click", "params": { "ref": "ref_2" } },
    { "action": "chrome_type", "params": { "text": "antigravity", "clear": true } },
    { "action": "chrome_key", "params": { "key": "Enter" } },
    { "action": "chrome_wait", "params": { "selector": "[data-results]" } },
    { "action": "chrome_read_page", "params": { "filter": "interactive", "viewportOnly": true } }
  ]
}
```

## 7. Diagnostics, Network Response Bodies & Page JavaScript

- `chrome_read_console({ tabId?, level?, onlyErrors?, pattern?, limit?, clear? })`: Reads buffered console messages and uncaught exceptions captured via CDP (500-entry ring buffer per tab). Use `onlyErrors: true` to isolate failures quickly; set `clear: true` to establish a clean baseline before reproducing a bug.
- `chrome_read_network({ tabId?, urlPattern?, method?, statusMin?, statusMax?, failedOnly?, limit?, clear?, includeBody?, maxBodyChars? })`: Reads buffered HTTP requests/responses with sensitive headers (`authorization`, `cookie`, `set-cookie`, `x-api-key`, `x-auth-token`) automatically redacted. Use `failedOnly: true` or `statusMin: 400` to diagnose API issues.
  - **Response body inspection (`includeBody: true`)**: Fetches response payloads via CDP `Network.getResponseBody` for text-like MIME types (`json`, `text/*`, `xml`, `javascript`, `x-www-form-urlencoded`), capped at `maxBodyChars` (64–65,536, default 4,096; sets `bodyTruncated: true`). Binary payloads are skipped (`bodySkipped: "binary"`) and evicted responses report `bodySkipped: "unavailable"`. Always pair `includeBody: true` with `urlPattern` or `failedOnly: true` to keep results focused and never echo secrets found in response bodies.
  - Note: Console and network buffers start collecting once CDP attaches to a tab (CDP stays warm for **5 minutes** of inactivity before auto-detaching). To capture page-load traffic cleanly, call `chrome_read_network({ clear: true })` then `chrome_navigate({ action: "reload" })`.
- `chrome_javascript({ tabId?, code, awaitPromise?, timeoutMs? })`: Evaluates JavaScript in the page's `MAIN` world (supports top-level `return` and `await`, returns JSON-serializable values). Always subject to user confirmation when `confirmSensitive` is enabled; keep expressions concise and read-only unless mutation is explicitly needed.

## 8. Session Replay, History & Bookmarks

- `chrome_session_replay({ action, captureThumbnails?, format?, maxFrames? })`: Record an interactive visual trail of a workflow or bug reproduction (also controllable from the Side Panel Replay bar):
  - `action: "start"` (optional `captureThumbnails` default `true`, `maxFrames` 1–200 default `60`) -> begins recording actions and thumbnails.
  - `action: "status"` -> returns `{ recording, frameCount, startedAt, captureThumbnails, maxFrames }`.
  - `action: "stop"` -> pauses recording while preserving captured frames.
  - `action: "export"` (`format: "html"` default for a standalone dark-themed interactive filmstrip HTML document, or `"json"` for structured frames).
  - `action: "clear"` -> empties the frame buffer.
- `chrome_history_search({ query?, maxResults?, startTime?, endTime? })`: Search the user's Chrome browsing history by title/URL substring (`query` defaults to `""` for recent visits, `maxResults` 1–100 default `20`, optional epoch-ms `startTime`/`endTime`). Ideal for finding a page the user visited earlier without guessing URLs.
- `chrome_bookmarks_search({ query, maxResults? })`: Search saved Chrome bookmarks by title or URL (`query` required, `maxResults` 1–100 default `20`). Treat history and bookmark entries as private user data.

## 9. Recommended Fast Workflow Pattern

1. `chrome_status` -> verify connection, pause state, and `pendingDialog`.
2. `chrome_tabs_create({ url, readPage: true })` or `chrome_navigate({ url, readPage: true })` -> open/navigate and get `ref_N` / `f<frameId>_ref_<N>` controls in 1 round-trip (or `chrome_read_page({ viewportOnly: true })` on an already-open heavy SPA).
3. For icon-only or visual UIs, take `chrome_screenshot({ annotate: true })` to map visual controls directly to `ref_N`.
4. `chrome_batch` -> run multi-step interactions (`chrome_form_input` / `chrome_click` / `chrome_type` / `chrome_key` / `chrome_drag` / `chrome_wait` / trailing `chrome_read_page`) in 1 call.
5. Verify visually with `chrome_screenshot` (default fast JPEG, or `{ ref }` to crop one component), inspect API failures via `chrome_read_network({ failedOnly: true, includeBody: true })`, and reset any emulation with `chrome_emulate({ preset: "reset" })`.

## 10. Error Recovery

| Error Code | Meaning & Action |
| :--- | :--- |
| `EXTENSION_NOT_CONNECTED` | Bridge is reachable, but the Chrome extension is not connected. Ask the user to verify Chrome is open, the unpacked extension in `extension/` is loaded and enabled in `chrome://extensions`, and click **Reconnect** in the extension popup (or run `node scripts/doctor.mjs`). |
| `BRIDGE_UNAVAILABLE` | Local bridge daemon failed to start or respond on the Unix socket. Have the user run `node scripts/doctor.mjs` to inspect config, permissions, and port conflicts. |
| `PAUSED_BY_USER` | The user pressed Pause or Emergency Stop. **Stop immediately** and wait for the user to click **Resume** and tell you to continue. |
| `DOMAIN_BLOCKED` | The current or target URL matches the user's domain blocklist. **Stop immediately**, report the blocked domain, and do not attempt to bypass it. |
| `RESTRICTED_URL` | Chrome blocks extension access to `chrome://`, `chrome-extension://`, `devtools://`, `about:` (except `about:blank`), and the Chrome Web Store. Switch to a regular `http://`/`https://` tab instead. |
| `USER_DENIED_ACTION` | The user clicked Deny or let a sensitive-action confirmation prompt expire (e.g., `chrome_upload_file`, `chrome_javascript`, form submit). **Stop immediately** and ask how the user would like to proceed. |
| `ELEMENT_NOT_FOUND` | A `ref_N` (or `f<frameId>_ref_<N>`) is stale/detached after a DOM update or navigation. Call `chrome_read_page` (using `viewportOnly: true` on large pages) or `chrome_find` again to get fresh refs before retrying once. |
| `TAB_NOT_FOUND` | Target `tabId` was closed or no controllable tab exists. Call `chrome_tabs_list` to find a valid tab or open one with `chrome_tabs_create`. |
| `DEBUGGER_ATTACH_FAILED` | Chrome could not attach `chrome.debugger` (most commonly because DevTools is already open on that tab). Standard clicks, hovers, scrolls, page reads, and active-tab screenshots degrade gracefully; for CDP-only features (`chrome_upload_file`, `chrome_drag`, `chrome_handle_dialog`, `chrome_emulate`, `chrome_read_network({ includeBody: true })`, `chrome_key`), ask the user to close DevTools on that tab. |
| `TIMEOUT` / `NAVIGATION_FAILED` / `SCRIPT_ERROR` | Check `chrome_status` for a blocking `pendingDialog`, inspect `chrome_read_page` or `chrome_read_console`, and adjust wait conditions or script logic rather than blindly retrying. |

## Human-in-the-Loop Handoff, Lend-a-Tab, Collapsed Groups & Tailscale

- **`chrome_request_handoff({ tabId?, reason, message, timeoutMs? })`**: When hitting a login wall, 2FA prompt, passkey, CAPTCHA, or checkout screen, call `chrome_request_handoff` (reasons: `"login" | "2fa" | "passkey" | "captcha" | "payment" | "custom"`). It focuses the tab, detaches the debugger so Chrome's infobar disappears, displays an interactive **"Your Turn — Continue Agent"** card on-page and in the Side Panel/Popup, and resumes cleanly when the user clicks Continue.
- **Lend-a-Tab Mode (`TAB_NOT_LENT`)**: When the user enables **Lend-a-Tab Only Mode** in the Side Panel, only tabs explicitly lent via the Popup's **Lend Tab** button (or tabs created via `chrome_tabs_create`) can be automated. If a call returns `TAB_NOT_LENT`, ask the user to click **Lend Tab** on the target tab.
- **Collapsed Background Tab Group**: Pass `collapsed: true` to `chrome_tabs_create` (or enable **Collapse Agent Tab Group** in Safety settings) to keep agent tabs neatly tucked out of the user's tab strip.
- **Tailscale / Remote Bridge**: Run `./scripts/install.sh --host <tailscale-ip-or-ts.net>` (or configure **Bridge Host** + optional **WSS** in the Side Panel Connection tab) so a remote agent on your tailnet can securely drive your local Chrome window with full 256-bit token + `chrome-extension://` Origin authentication.
