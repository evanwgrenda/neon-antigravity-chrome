/**
 * Antigravity Chrome — Canonical Shared Protocol Module
 *
 * IMPORTANT:
 * - This module MUST remain 100% environment-agnostic ESM (ZERO Node-only imports,
 *   ZERO browser-only globals). It is imported directly by Node (`server/`, `tests/`)
 *   and synced verbatim to `extension/shared/protocol.mjs` for the MV3 Chrome Extension.
 */

export const PROTOCOL_VERSION = '1.0.0';
export const MCP_PROTOCOL_VERSION = '2025-03-26';
export const SUPPORTED_MCP_PROTOCOL_VERSIONS = Object.freeze([
  '2025-03-26',
  '2024-11-05',
]);

export const PLUGIN_NAME = 'antigravity-chrome';
export const MCP_SERVER_NAME = 'antigravity-chrome';
export const MCP_SERVER_VERSION = '0.1.0';

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 18792;
export const WS_PATH = '/ws';
export const HEALTH_PATH = '/health';

export const HEARTBEAT_INTERVAL_MS = 20_000;
export const HEARTBEAT_TIMEOUT_MS = 50_000;
export const AUTH_TIMEOUT_MS = 5_000;
export const DEFAULT_ACTION_TIMEOUT_MS = 30_000;
export const CONFIRMATION_TIMEOUT_MS = 65_000;
export const HANDOFF_TIMEOUT_MS = 300_000; // 5 minutes default for human 2FA/login handoff
export const DEBUGGER_IDLE_DETACH_MS = 300_000; // 5 minutes
export const OVERLAY_IDLE_HIDE_MS = 15_000;
export const MAX_WS_PAYLOAD_BYTES = 32 * 1024 * 1024; // 32 MiB
export const MAX_LOG_BUFFER_ENTRIES = 500;
export const MAX_ACTION_LOG_ENTRIES = 200;

export const WS_CLOSE_CODES = Object.freeze({
  NORMAL: 1000,
  GOING_AWAY: 1001,
  PROTOCOL_ERROR_RFC: 1002,
  POLICY_VIOLATION: 1008,
  MESSAGE_TOO_BIG: 1009,
  UNAUTHORIZED: 4001,
  REPLACED: 4002,
  PROTOCOL_ERROR: 4003,
  SERVER_SHUTDOWN: 4004,
});

export const ERROR_CODES = Object.freeze({
  EXTENSION_NOT_CONNECTED: 'EXTENSION_NOT_CONNECTED',
  BRIDGE_UNAVAILABLE: 'BRIDGE_UNAVAILABLE',
  UNAUTHORIZED: 'UNAUTHORIZED',
  PAUSED_BY_USER: 'PAUSED_BY_USER',
  DOMAIN_BLOCKED: 'DOMAIN_BLOCKED',
  RESTRICTED_URL: 'RESTRICTED_URL',
  USER_DENIED_ACTION: 'USER_DENIED_ACTION',
  TAB_NOT_LENT: 'TAB_NOT_LENT',
  TAB_NOT_FOUND: 'TAB_NOT_FOUND',
  ELEMENT_NOT_FOUND: 'ELEMENT_NOT_FOUND',
  DEBUGGER_ATTACH_FAILED: 'DEBUGGER_ATTACH_FAILED',
  INVALID_PARAMS: 'INVALID_PARAMS',
  UNKNOWN_TOOL: 'UNKNOWN_TOOL',
  TIMEOUT: 'TIMEOUT',
  EXECUTION_ERROR: 'EXECUTION_ERROR',
  NAVIGATION_FAILED: 'NAVIGATION_FAILED',
  SCRIPT_ERROR: 'SCRIPT_ERROR',
});

/**
 * Bridge <-> Extension WebSocket message types.
 */
export const WS_MSG_TYPES = Object.freeze({
  // Extension -> Bridge
  HELLO: 'hello',
  PING: 'ping',
  RESPONSE: 'response',
  EVENT: 'event',
  // Bridge -> Extension
  HELLO_ACK: 'hello_ack',
  PONG: 'pong',
  REQUEST: 'request',
  CANCEL: 'cancel',
  ERROR: 'error',
});

/**
 * Extension -> Bridge asynchronous event names.
 */
export const EXTENSION_EVENTS = Object.freeze({
  STATE_UPDATE: 'state_update',
  CONFIRMATION_REQUESTED: 'confirmation_requested',
  CONFIRMATION_RESOLVED: 'confirmation_resolved',
  HANDOFF_REQUESTED: 'handoff_requested',
  HANDOFF_RESOLVED: 'handoff_resolved',
  ACTION_LOG: 'action_log',
});

/**
 * MCP Client <-> Bridge Daemon Unix-socket NDJSON message types.
 */
export const IPC_MSG_TYPES = Object.freeze({
  // Client -> Bridge
  REGISTER: 'register',
  CALL: 'call',
  CANCEL: 'cancel',
  STATUS: 'status',
  PING: 'ping',
  // Bridge -> Client
  REGISTERED: 'registered',
  RESULT: 'result',
  EVENT: 'event',
  STATUS_RESULT: 'status_result',
  PONG: 'pong',
  ERROR: 'error',
});

/**
 * Chrome Extension internal message types (Service Worker <-> Content Script / UI).
 */
export const EXT_MSG_TYPES = Object.freeze({
  // Service Worker -> Content Script
  CS_PING: 'cs_ping',
  CS_READ_PAGE: 'cs_read_page',
  CS_GET_PAGE_TEXT: 'cs_get_page_text',
  CS_FIND: 'cs_find',
  CS_RESOLVE_REF: 'cs_resolve_ref',
  CS_DOM_CLICK: 'cs_dom_click',
  CS_DOM_HOVER: 'cs_dom_hover',
  CS_DOM_SCROLL: 'cs_dom_scroll',
  CS_FORM_INPUT: 'cs_form_input',
  CS_WAIT: 'cs_wait',
  CS_OVERLAY_UPDATE: 'cs_overlay_update',
  CS_SHOW_CLICK_RIPPLE: 'cs_show_click_ripple',
  CS_CONFIRM_PROMPT: 'cs_confirm_prompt',
  CS_CONFIRM_DISMISS: 'cs_confirm_dismiss',
  CS_ANNOTATE_SHOW: 'cs_annotate_show',
  CS_ANNOTATE_HIDE: 'cs_annotate_hide',
  CS_FRAME_OFFSET: 'cs_frame_offset',
  CS_HANDOFF_PROMPT: 'cs_handoff_prompt',
  CS_HANDOFF_DISMISS: 'cs_handoff_dismiss',
  // Content Script -> Service Worker
  CS_USER_PAUSE: 'cs_user_pause',
  CS_USER_STOP: 'cs_user_stop',
  CS_CONFIRM_RESPONSE: 'cs_confirm_response',
  CS_HANDOFF_RESPONSE: 'cs_handoff_response',
  // UI (Popup / Side Panel) <-> Service Worker
  UI_GET_STATE: 'ui_get_state',
  UI_SET_PAUSED: 'ui_set_paused',
  UI_EMERGENCY_STOP: 'ui_emergency_stop',
  UI_UPDATE_SETTINGS: 'ui_update_settings',
  UI_UPDATE_CONNECTION: 'ui_update_connection',
  UI_RECONNECT: 'ui_reconnect',
  UI_CLEAR_LOGS: 'ui_clear_logs',
  UI_CONFIRM_DECISION: 'ui_confirm_decision',
  UI_HANDOFF_DECISION: 'ui_handoff_decision',
  UI_LEND_TAB: 'ui_lend_tab',
  UI_UNLEND_TAB: 'ui_unlend_tab',
  UI_BLOCK_DOMAIN: 'ui_block_domain',
  UI_UNBLOCK_DOMAIN: 'ui_unblock_domain',
  UI_REPLAY_ACTION: 'ui_replay_action',
  UI_STATE_PUSH: 'ui_state_push',
});

/**
 * Canonical tool / action names (1:1 between MCP tools and Bridge/Extension actions).
 */
export const TOOL_NAMES = Object.freeze({
  STATUS: 'chrome_status',
  // Tabs & Windows
  TABS_LIST: 'chrome_tabs_list',
  TABS_CREATE: 'chrome_tabs_create',
  TABS_CLOSE: 'chrome_tabs_close',
  TABS_FOCUS: 'chrome_tabs_focus',
  // Navigation
  NAVIGATE: 'chrome_navigate',
  // Page Perception
  READ_PAGE: 'chrome_read_page',
  GET_PAGE_TEXT: 'chrome_get_page_text',
  FIND: 'chrome_find',
  SCREENSHOT: 'chrome_screenshot',
  // Trusted Interaction
  CLICK: 'chrome_click',
  HOVER: 'chrome_hover',
  TYPE: 'chrome_type',
  KEY: 'chrome_key',
  SCROLL: 'chrome_scroll',
  FORM_INPUT: 'chrome_form_input',
  WAIT: 'chrome_wait',
  // Diagnostics & JavaScript
  JAVASCRIPT: 'chrome_javascript',
  READ_CONSOLE: 'chrome_read_console',
  READ_NETWORK: 'chrome_read_network',
  // Batching
  BATCH: 'chrome_batch',
  // Files, Downloads, Advanced Interaction & Emulation
  UPLOAD_FILE: 'chrome_upload_file',
  DOWNLOADS: 'chrome_downloads',
  DRAG: 'chrome_drag',
  HANDLE_DIALOG: 'chrome_handle_dialog',
  EMULATE: 'chrome_emulate',
  // Session Replay & Browser Data
  SESSION_REPLAY: 'chrome_session_replay',
  HISTORY_SEARCH: 'chrome_history_search',
  BOOKMARKS_SEARCH: 'chrome_bookmarks_search',
  // Human-in-the-Loop Handoff
  REQUEST_HANDOFF: 'chrome_request_handoff',
});

const MODIFIER_ENUM = ['Alt', 'Control', 'Meta', 'Shift'];

/**
 * Complete tool catalog with JSON Schemas (Draft-07 / MCP compatible) and policy metadata.
 */
export const TOOLS = Object.freeze([
  {
    name: TOOL_NAMES.STATUS,
    description:
      'Check Antigravity Chrome connection status, pause state, active controlled tab, and safety settings. Works even when the Chrome extension is disconnected or paused.',
    readOnly: true,
    requiresTab: false,
    sensitive: false,
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.TABS_LIST,
    description:
      'List open Google Chrome tabs across windows, including tab IDs, titles, URLs, active state, and Antigravity tab group membership.',
    readOnly: true,
    requiresTab: false,
    sensitive: false,
    inputSchema: {
      type: 'object',
      properties: {
        windowId: {
          type: 'integer',
          description: 'Optional Chrome window ID to filter tabs.',
        },
        onlyGroup: {
          type: 'boolean',
          description: 'If true, only return tabs in the dedicated Antigravity tab group.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.TABS_CREATE,
    description:
      'Open a new tab in Google Chrome at the specified URL, optionally placing it in the dedicated Antigravity tab group.',
    readOnly: false,
    requiresTab: false,
    sensitive: 'conditional',
    inputSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'URL to open (must be http:// or https://). Defaults to about:blank if omitted.',
        },
        active: {
          type: 'boolean',
          description: 'Whether to immediately focus the new tab. Defaults to true.',
        },
        windowId: {
          type: 'integer',
          description: 'Optional Chrome window ID to create the tab in.',
        },
        inAntigravityGroup: {
          type: 'boolean',
          description: 'Whether to add the new tab to the Antigravity tab group. Defaults to the extension setting (true).',
        },
        collapsed: {
          type: 'boolean',
          description: 'If true, keep the Antigravity tab group collapsed in the background (defaults to the extension collapseAntigravityGroup setting).',
        },
        readPage: {
          type: 'boolean',
          description: 'If true, wait for domcontentloaded and immediately return an interactive page snapshot (same shape as chrome_read_page) under response.page in one round-trip.',
        },
        readPageFilter: {
          type: 'string',
          enum: ['interactive', 'all'],
          description: 'Element filter used when readPage is true. Defaults to "interactive".',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.TABS_CLOSE,
    description: 'Close one or more Google Chrome tabs by tab ID.',
    readOnly: false,
    requiresTab: false,
    sensitive: false,
    inputSchema: {
      type: 'object',
      properties: {
        tabId: {
          type: 'integer',
          description: 'Single Chrome tab ID to close.',
        },
        tabIds: {
          type: 'array',
          items: { type: 'integer' },
          minItems: 1,
          description: 'List of Chrome tab IDs to close.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.TABS_FOCUS,
    description: 'Activate (focus) a specific Google Chrome tab and optionally bring its window to the front.',
    readOnly: false,
    requiresTab: false,
    sensitive: false,
    inputSchema: {
      type: 'object',
      properties: {
        tabId: {
          type: 'integer',
          description: 'Chrome tab ID to activate.',
        },
        focusWindow: {
          type: 'boolean',
          description: 'Whether to focus the containing Chrome window. Defaults to true.',
        },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.NAVIGATE,
    description:
      'Navigate a Chrome tab to a URL, go back/forward in history, or reload the page.',
    readOnly: false,
    requiresTab: true,
    sensitive: 'conditional',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: {
          type: 'integer',
          description: 'Target tab ID. Defaults to the active tab.',
        },
        action: {
          type: 'string',
          enum: ['url', 'back', 'forward', 'reload'],
          description: 'Navigation action. Defaults to "url" when url is provided.',
        },
        url: {
          type: 'string',
          description: 'Destination URL when action is "url" (http:// or https://).',
        },
        waitUntil: {
          type: 'string',
          enum: ['load', 'domcontentloaded', 'none'],
          description: 'When to consider navigation complete. Defaults to "domcontentloaded".',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 500,
          maximum: 60000,
          description: 'Navigation timeout in milliseconds. Defaults to 30000.',
        },
        readPage: {
          type: 'boolean',
          description: 'If true, immediately return a page snapshot (same shape as chrome_read_page) under response.page once navigation completes.',
        },
        readPageFilter: {
          type: 'string',
          enum: ['interactive', 'all'],
          description: 'Element filter used when readPage is true. Defaults to "interactive".',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.READ_PAGE,
    description:
      'Read a structured accessibility and interactive DOM tree of the page with stable ref_1..ref_N IDs, roles, labels, states, and viewport bounding boxes. Use this before clicking or typing.',
    readOnly: true,
    requiresTab: true,
    sensitive: false,
    inputSchema: {
      type: 'object',
      properties: {
        tabId: {
          type: 'integer',
          description: 'Target tab ID. Defaults to the active tab.',
        },
        filter: {
          type: 'string',
          enum: ['interactive', 'all'],
          description: 'Filter elements to interactive controls ("interactive", default) or full semantic tree ("all").',
        },
        depth: {
          type: 'integer',
          minimum: 1,
          maximum: 30,
          description: 'Maximum DOM traversal depth. Defaults to 15.',
        },
        refId: {
          type: 'string',
          description: 'Optional existing ref_N ID to scope traversal to a subtree.',
        },
        maxChars: {
          type: 'integer',
          minimum: 1000,
          maximum: 200000,
          description: 'Maximum characters in the serialized tree output. Defaults to 50000.',
        },
        viewportOnly: {
          type: 'boolean',
          description: 'If true, only include elements intersecting the current viewport (faster on large SPAs). Defaults to false.',
        },
        includeFrames: {
          type: 'boolean',
          description: 'If true, include accessible subframes with frame-scoped refs (f<frameId>_ref_<N>). Defaults to true.',
        },
        includeShadowDom: {
          type: 'boolean',
          description: 'If true, recursively traverse open Shadow DOM roots. Defaults to true.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.GET_PAGE_TEXT,
    description:
      'Extract clean, human-readable text content from the page (stripping scripts, styles, and hidden chrome).',
    readOnly: true,
    requiresTab: true,
    sensitive: false,
    inputSchema: {
      type: 'object',
      properties: {
        tabId: {
          type: 'integer',
          description: 'Target tab ID. Defaults to the active tab.',
        },
        selector: {
          type: 'string',
          description: 'Optional CSS selector to scope text extraction.',
        },
        maxChars: {
          type: 'integer',
          minimum: 500,
          maximum: 200000,
          description: 'Maximum text length to return. Defaults to 50000.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.FIND,
    description:
      'Search page elements by visible text, accessible label, ARIA role, or CSS selector and return matching elements with stable ref_N IDs and bounding boxes.',
    readOnly: true,
    requiresTab: true,
    sensitive: false,
    inputSchema: {
      type: 'object',
      properties: {
        tabId: {
          type: 'integer',
          description: 'Target tab ID. Defaults to the active tab.',
        },
        query: {
          type: 'string',
          description: 'Case-insensitive text/label search query.',
        },
        role: {
          type: 'string',
          description: 'Optional ARIA role or HTML tag filter (e.g. "button", "link", "textbox").',
        },
        selector: {
          type: 'string',
          description: 'Optional CSS selector to match elements directly.',
        },
        visibleOnly: {
          type: 'boolean',
          description: 'Only return visible elements. Defaults to true.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: 'Maximum matches to return. Defaults to 20.',
        },
        includeFrames: {
          type: 'boolean',
          description: 'If true, search accessible subframes with frame-scoped refs (f<frameId>_ref_<N>). Defaults to true.',
        },
        includeShadowDom: {
          type: 'boolean',
          description: 'If true, recursively search open Shadow DOM roots. Defaults to true.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.SCREENSHOT,
    description:
      'Capture a screenshot of the visible tab, full page, or a specific ref_N element, optionally overlaid with Set-of-Mark numbered ref_N annotations.',
    readOnly: true,
    requiresTab: true,
    sensitive: false,
    inputSchema: {
      type: 'object',
      properties: {
        tabId: {
          type: 'integer',
          description: 'Target tab ID. Defaults to the active tab.',
        },
        format: {
          type: 'string',
          enum: ['png', 'jpeg'],
          description: 'Image encoding format. Defaults to "jpeg" for faster transfer (pass "png" for lossless).',
        },
        quality: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: 'JPEG quality (1-100). Ignored for PNG. Defaults to 75.',
        },
        fullPage: {
          type: 'boolean',
          description: 'Capture full scrollable page via CDP. Defaults to false (visible viewport).',
        },
        clip: {
          type: 'object',
          description: 'Optional CSS pixel clip rectangle.',
          properties: {
            x: { type: 'number', minimum: 0 },
            y: { type: 'number', minimum: 0 },
            width: { type: 'number', minimum: 1 },
            height: { type: 'number', minimum: 1 },
          },
          required: ['x', 'y', 'width', 'height'],
          additionalProperties: false,
        },
        annotate: {
          type: 'boolean',
          description: 'If true, temporarily draw high-contrast Set-of-Mark ref_N badges over visible interactive elements and return annotations in metadata. Defaults to false.',
        },
        ref: {
          type: 'string',
          minLength: 1,
          description: 'Optional element ref_N (or f<frameId>_ref_<N>) to capture an element-cropped screenshot.',
        },
        padding: {
          type: 'integer',
          minimum: 0,
          maximum: 200,
          description: 'Extra CSS pixel padding around the target element when ref is provided (0-200). Defaults to 8.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.CLICK,
    description:
      'Click an element (by ref_N, visible text/label, CSS selector, or viewport CSS coordinates x/y). Uses single-hop fast DOM click by default for left clicks on DOM targets, or CDP for coordinates, modifiers, and right/middle clicks.',
    readOnly: false,
    requiresTab: true,
    sensitive: 'conditional',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: {
          type: 'integer',
          description: 'Target tab ID. Defaults to the active tab.',
        },
        ref: {
          type: 'string',
          description: 'Element reference ID (e.g. "ref_12") from chrome_read_page or chrome_find.',
        },
        text: {
          type: 'string',
          minLength: 1,
          description: 'Optional visible button/link text or accessible label to click directly in 1 call without reading the page first.',
        },
        selector: {
          type: 'string',
          minLength: 1,
          description: 'Optional CSS selector of the element to click directly in 1 call.',
        },
        x: {
          type: 'number',
          description: 'Viewport X coordinate in CSS pixels (used if ref/text/selector are omitted).',
        },
        y: {
          type: 'number',
          description: 'Viewport Y coordinate in CSS pixels (used if ref/text/selector are omitted).',
        },
        button: {
          type: 'string',
          enum: ['left', 'right', 'middle'],
          description: 'Mouse button. Defaults to "left".',
        },
        clickCount: {
          type: 'integer',
          minimum: 1,
          maximum: 3,
          description: 'Number of clicks (1=single, 2=double, 3=triple). Defaults to 1.',
        },
        modifiers: {
          type: 'array',
          items: { type: 'string', enum: MODIFIER_ENUM },
          description: 'Optional modifier keys held during click.',
        },
        method: {
          type: 'string',
          enum: ['auto', 'dom', 'cdp'],
          description: 'Execution mode: "auto" (default, single-hop DOM click for standard left clicks on DOM targets, CDP otherwise), "dom", or "cdp".',
        },
        readPage: {
          type: 'boolean',
          description: 'If true, immediately return an updated interactive page snapshot under response.page after clicking.',
        },
        readPageFilter: {
          type: 'string',
          enum: ['interactive', 'all'],
          description: 'Element filter used when readPage is true. Defaults to "interactive".',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.HOVER,
    description:
      'Move the mouse cursor over an element (by ref_N, text, selector, or coordinates) to trigger hover menus and tooltips.',
    readOnly: false,
    requiresTab: true,
    sensitive: false,
    inputSchema: {
      type: 'object',
      properties: {
        tabId: {
          type: 'integer',
          description: 'Target tab ID. Defaults to the active tab.',
        },
        ref: {
          type: 'string',
          description: 'Element reference ID (e.g. "ref_12").',
        },
        text: {
          type: 'string',
          description: 'Direct visible text/label of the element to hover (no prior read_page required).',
        },
        selector: {
          type: 'string',
          description: 'Direct CSS selector of the element to hover (no prior read_page required).',
        },
        method: {
          type: 'string',
          enum: ['auto', 'dom', 'cdp'],
          description:
            'Hover dispatch strategy. Defaults to "auto" (single-hop DOM hover when no debugger is attached; falls back cleanly).',
        },
        x: {
          type: 'number',
          description: 'Viewport X coordinate in CSS pixels (used if ref/text/selector are omitted).',
        },
        y: {
          type: 'number',
          description: 'Viewport Y coordinate in CSS pixels (used if ref/text/selector are omitted).',
        },
        readPage: {
          type: 'boolean',
          description: 'If true, include an updated read_page snapshot after hovering (ideal for dropdown menus).',
        },
        readPageFilter: {
          type: 'string',
          enum: ['interactive', 'all'],
          description: 'Filter used when readPage is true. Defaults to "interactive".',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.TYPE,
    description:
      'Type text into the currently focused element or into a specified ref_N element using trusted input events.',
    readOnly: false,
    requiresTab: true,
    sensitive: 'conditional',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: {
          type: 'integer',
          description: 'Target tab ID. Defaults to the active tab.',
        },
        text: {
          type: 'string',
          description: 'Text string to type.',
        },
        ref: {
          type: 'string',
          description: 'Optional element ref_N to focus/click before typing.',
        },
        selector: {
          type: 'string',
          description: 'Optional CSS selector of an input/textarea/editable element to focus and type into.',
        },
        method: {
          type: 'string',
          enum: ['auto', 'dom', 'cdp'],
          description:
            'Typing strategy. Defaults to "auto" (single-hop DOM input when zero-delay and no debugger is attached, falling back to CDP if needed).',
        },
        clear: {
          type: 'boolean',
          description: 'If true, clear existing text in the focused input before typing. Defaults to false.',
        },
        submit: {
          type: 'boolean',
          description: 'If true, press Enter after typing. Defaults to false.',
        },
        delayMs: {
          type: 'integer',
          minimum: 0,
          maximum: 500,
          description: 'Optional delay in milliseconds between keystrokes. Defaults to 0.',
        },
        readPage: {
          type: 'boolean',
          description: 'If true, include the updated interactive read_page snapshot in the response.',
        },
        readPageFilter: {
          type: 'string',
          enum: ['interactive', 'all'],
          description: 'Filter used when readPage is true. Defaults to "interactive".',
        },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.KEY,
    description:
      'Press a keyboard key or shortcut combination (e.g. "Enter", "Tab", "Escape", "ArrowDown", "Backspace", "a" with modifiers ["Meta"]).',
    readOnly: false,
    requiresTab: true,
    sensitive: 'conditional',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: {
          type: 'integer',
          description: 'Target tab ID. Defaults to the active tab.',
        },
        key: {
          type: 'string',
          minLength: 1,
          description: 'Key name (DOM KeyboardEvent.key, e.g. "Enter", "Escape", "Tab", "Backspace", "ArrowDown", "k").',
        },
        modifiers: {
          type: 'array',
          items: { type: 'string', enum: MODIFIER_ENUM },
          description: 'Optional modifier keys held during press.',
        },
        repeat: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: 'Number of times to press the key. Defaults to 1.',
        },
      },
      required: ['key'],
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.SCROLL,
    description:
      'Scroll the page or a scrollable element container by direction/pixels, to top/bottom, or scroll a ref_N element into view.',
    readOnly: false,
    requiresTab: true,
    sensitive: false,
    inputSchema: {
      type: 'object',
      properties: {
        tabId: {
          type: 'integer',
          description: 'Target tab ID. Defaults to the active tab.',
        },
        direction: {
          type: 'string',
          enum: ['up', 'down', 'left', 'right'],
          description: 'Scroll direction.',
        },
        amount: {
          type: 'number',
          minimum: 1,
          maximum: 20000,
          description: 'Scroll distance in CSS pixels when direction is set. Defaults to 600.',
        },
        deltaX: {
          type: 'number',
          description: 'Explicit horizontal scroll delta in pixels.',
        },
        deltaY: {
          type: 'number',
          description: 'Explicit vertical scroll delta in pixels.',
        },
        to: {
          type: 'string',
          enum: ['top', 'bottom'],
          description: 'Jump directly to top or bottom of page/container.',
        },
        ref: {
          type: 'string',
          description: 'Optional element ref_N to scroll into view (when intoView=true) or scroll within.',
        },
        intoView: {
          type: 'boolean',
          description: 'When ref is provided, scroll that element into the viewport center.',
        },
        x: {
          type: 'number',
          description: 'Optional viewport X coordinate for wheel scroll target.',
        },
        y: {
          type: 'number',
          description: 'Optional viewport Y coordinate for wheel scroll target.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.FORM_INPUT,
    description:
      'Set the value of a form control (input, textarea, select, checkbox, radio, or contenteditable) by ref_N or CSS selector, firing framework-compatible input and change events.',
    readOnly: false,
    requiresTab: true,
    sensitive: 'conditional',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: {
          type: 'integer',
          description: 'Target tab ID. Defaults to the active tab.',
        },
        ref: {
          type: 'string',
          minLength: 1,
          description: 'Element reference ID (e.g. "ref_7").',
        },
        selector: {
          type: 'string',
          minLength: 1,
          description: 'Direct CSS selector of the form control (no prior read_page required).',
        },
        value: {
          oneOf: [
            { type: 'string' },
            { type: 'boolean' },
            { type: 'number' },
          ],
          description: 'Value to set (boolean for checkbox/radio, string/number for text/select/range).',
        },
        readPage: {
          type: 'boolean',
          description: 'If true, include an updated read_page snapshot after setting the value.',
        },
        readPageFilter: {
          type: 'string',
          enum: ['interactive', 'all'],
          description: 'Filter used when readPage is true. Defaults to "interactive".',
        },
      },
      required: ['value'],
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.WAIT,
    description:
      'Wait for a fixed duration, a CSS selector to appear, visible text to appear/disappear, or the URL to contain a substring.',
    readOnly: true,
    requiresTab: true,
    sensitive: false,
    inputSchema: {
      type: 'object',
      properties: {
        tabId: {
          type: 'integer',
          description: 'Target tab ID. Defaults to the active tab.',
        },
        ms: {
          type: 'integer',
          minimum: 50,
          maximum: 30000,
          description: 'Fixed wait duration in milliseconds.',
        },
        selector: {
          type: 'string',
          description: 'Wait until a visible element matches this CSS selector.',
        },
        text: {
          type: 'string',
          description: 'Wait until this text appears visibly on the page.',
        },
        textGone: {
          type: 'string',
          description: 'Wait until this text is no longer visible on the page.',
        },
        urlIncludes: {
          type: 'string',
          description: 'Wait until the tab URL contains this substring.',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 500,
          maximum: 30000,
          description: 'Maximum time to wait for condition. Defaults to 10000.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.JAVASCRIPT,
    description:
      'Execute a JavaScript expression or async IIFE in the page MAIN world and return its JSON-serializable result.',
    readOnly: false,
    requiresTab: true,
    sensitive: true,
    inputSchema: {
      type: 'object',
      properties: {
        tabId: {
          type: 'integer',
          description: 'Target tab ID. Defaults to the active tab.',
        },
        code: {
          type: 'string',
          minLength: 1,
          description: 'JavaScript expression or function body to evaluate in the page context.',
        },
        awaitPromise: {
          type: 'boolean',
          description: 'Await returned Promise before responding. Defaults to true.',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 500,
          maximum: 30000,
          description: 'Evaluation timeout in milliseconds. Defaults to 10000.',
        },
      },
      required: ['code'],
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.READ_CONSOLE,
    description:
      'Read buffered browser console logs and uncaught exceptions captured on a tab via Chrome DevTools Protocol.',
    readOnly: true,
    requiresTab: true,
    sensitive: false,
    inputSchema: {
      type: 'object',
      properties: {
        tabId: {
          type: 'integer',
          description: 'Target tab ID. Defaults to the active tab.',
        },
        level: {
          type: 'string',
          enum: ['all', 'error', 'warn', 'info', 'log', 'debug'],
          description: 'Minimum/exact log level filter. Defaults to "all".',
        },
        onlyErrors: {
          type: 'boolean',
          description: 'Shortcut to return only error logs and uncaught exceptions.',
        },
        pattern: {
          type: 'string',
          description: 'Optional case-insensitive substring or regex pattern to filter messages.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 500,
          description: 'Maximum entries to return (most recent). Defaults to 50.',
        },
        clear: {
          type: 'boolean',
          description: 'Clear the console buffer after reading. Defaults to false.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.READ_NETWORK,
    description:
      'Read buffered network requests and responses captured on a tab via Chrome DevTools Protocol (sensitive auth/cookie headers redacted).',
    readOnly: true,
    requiresTab: true,
    sensitive: false,
    inputSchema: {
      type: 'object',
      properties: {
        tabId: {
          type: 'integer',
          description: 'Target tab ID. Defaults to the active tab.',
        },
        urlPattern: {
          type: 'string',
          description: 'Optional case-insensitive substring filter on request URL.',
        },
        method: {
          type: 'string',
          description: 'Optional HTTP method filter (e.g. "GET", "POST").',
        },
        statusMin: {
          type: 'integer',
          minimum: 100,
          maximum: 599,
          description: 'Minimum HTTP status code filter.',
        },
        statusMax: {
          type: 'integer',
          minimum: 100,
          maximum: 599,
          description: 'Maximum HTTP status code filter.',
        },
        failedOnly: {
          type: 'boolean',
          description: 'Return only network failures and HTTP >= 400 responses.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 500,
          description: 'Maximum entries to return (most recent). Defaults to 50.',
        },
        clear: {
          type: 'boolean',
          description: 'Clear the network buffer after reading. Defaults to false.',
        },
        includeBody: {
          type: 'boolean',
          description: 'If true, fetch text/JSON response bodies via CDP Network.getResponseBody (skips binary payloads). Defaults to false.',
        },
        maxBodyChars: {
          type: 'integer',
          minimum: 64,
          maximum: 65536,
          description: 'Maximum characters per response body when includeBody is true (64-65536). Defaults to 4096.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.BATCH,
    description:
      'Execute a sequence of 1 to 20 browser tool actions sequentially in a single round-trip (e.g. click, type, key, wait, read_page) to eliminate per-step MCP/IPC latency. Disallows nested chrome_batch, chrome_status, and chrome_session_replay.',
    readOnly: false,
    requiresTab: false,
    sensitive: 'conditional',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: {
          type: 'integer',
          description: 'Optional default target tab ID inherited by steps that omit tabId.',
        },
        stopOnError: {
          type: 'boolean',
          description: 'Stop executing remaining steps after the first failed step unless that step sets continueOnError=true. Defaults to true.',
        },
        steps: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          description: 'Ordered list of 1 to 20 browser tool steps to execute sequentially.',
          items: {
            type: 'object',
            properties: {
              action: {
                type: 'string',
                minLength: 1,
                description: 'Canonical chrome_* tool name to execute (any tool except chrome_batch, chrome_status, and chrome_session_replay).',
              },
              params: {
                type: 'object',
                description: 'Tool arguments object for this step.',
              },
              continueOnError: {
                type: 'boolean',
                description: 'If true, continue executing subsequent steps even if this step fails.',
              },
            },
            required: ['action'],
            additionalProperties: false,
          },
        },
      },
      required: ['steps'],
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.UPLOAD_FILE,
    description:
      'Attach one or more local files to an <input type="file"> element via Chrome DevTools Protocol (DOM.setFileInputFiles). Marked sensitive for user confirmation.',
    readOnly: false,
    requiresTab: true,
    sensitive: true,
    inputSchema: {
      type: 'object',
      properties: {
        tabId: {
          type: 'integer',
          description: 'Target tab ID. Defaults to the active tab.',
        },
        ref: {
          type: 'string',
          minLength: 1,
          description: 'Element reference ID (e.g. "ref_5" or "f2_ref_3") for the file input.',
        },
        selector: {
          type: 'string',
          minLength: 1,
          description: 'CSS selector matching the <input type="file"> element (used if ref is omitted).',
        },
        files: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          minItems: 1,
          maxItems: 20,
          description: 'Absolute local file paths to attach (1 to 20 files).',
        },
      },
      required: ['files'],
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.DOWNLOADS,
    description:
      'List recent Google Chrome downloads or wait for an in-progress/new download to complete.',
    readOnly: true,
    requiresTab: false,
    sensitive: false,
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'wait'],
          description: 'Download operation: "list" (default) or "wait" for completion.',
        },
        query: {
          type: 'string',
          description: 'Optional substring filter matching filename or URL.',
        },
        state: {
          type: 'string',
          enum: ['in_progress', 'interrupted', 'complete'],
          description: 'Optional download state filter.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: 'Maximum downloads to return (1-100). Defaults to 20.',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 1000,
          maximum: 120000,
          description: 'Wait timeout in milliseconds when action="wait" (1000-120000). Defaults to 30000.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.DRAG,
    description:
      'Perform a smooth trusted mouse drag-and-drop from a source element/coordinates to a destination element/coordinates via CDP pointer interpolation.',
    readOnly: false,
    requiresTab: true,
    sensitive: false,
    inputSchema: {
      type: 'object',
      properties: {
        tabId: {
          type: 'integer',
          description: 'Target tab ID. Defaults to the active tab.',
        },
        fromRef: {
          type: 'string',
          minLength: 1,
          description: 'Source element ref_N (or f<frameId>_ref_<N>) to drag from.',
        },
        fromX: {
          type: 'number',
          description: 'Source viewport X coordinate in CSS pixels (used if fromRef is omitted).',
        },
        fromY: {
          type: 'number',
          description: 'Source viewport Y coordinate in CSS pixels (used if fromRef is omitted).',
        },
        toRef: {
          type: 'string',
          minLength: 1,
          description: 'Destination element ref_N (or f<frameId>_ref_<N>) to drop onto.',
        },
        toX: {
          type: 'number',
          description: 'Destination viewport X coordinate in CSS pixels (used if toRef is omitted).',
        },
        toY: {
          type: 'number',
          description: 'Destination viewport Y coordinate in CSS pixels (used if toRef is omitted).',
        },
        steps: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: 'Number of intermediate pointer move steps (1-50). Defaults to 10.',
        },
        button: {
          type: 'string',
          enum: ['left', 'right', 'middle'],
          description: 'Mouse button held during drag. Defaults to "left".',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.HANDLE_DIALOG,
    description:
      'Accept or dismiss an open native JavaScript alert(), confirm(), prompt(), or beforeunload dialog via CDP Page.handleJavaScriptDialog.',
    readOnly: false,
    requiresTab: true,
    sensitive: 'conditional',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: {
          type: 'integer',
          description: 'Target tab ID. Defaults to the active tab.',
        },
        accept: {
          type: 'boolean',
          description: 'True to accept/OK the dialog, false to dismiss/Cancel.',
        },
        promptText: {
          type: 'string',
          description: 'Optional response text for JavaScript prompt() dialogs when accept=true.',
        },
      },
      required: ['accept'],
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.EMULATE,
    description:
      'Emulate device viewport size, mobile/tablet presets, deviceScaleFactor, User-Agent, or CSS prefers-color-scheme on a tab via CDP Emulation (or pass preset="reset" to restore).',
    readOnly: false,
    requiresTab: true,
    sensitive: false,
    inputSchema: {
      type: 'object',
      properties: {
        tabId: {
          type: 'integer',
          description: 'Target tab ID. Defaults to the active tab.',
        },
        preset: {
          type: 'string',
          enum: ['desktop', 'mobile', 'tablet', 'reset'],
          description: 'Viewport preset ("mobile", "tablet", "desktop", or "reset" to clear overrides).',
        },
        width: {
          type: 'integer',
          minimum: 100,
          maximum: 4096,
          description: 'Custom viewport width in CSS pixels (100-4096).',
        },
        height: {
          type: 'integer',
          minimum: 100,
          maximum: 4096,
          description: 'Custom viewport height in CSS pixels (100-4096).',
        },
        deviceScaleFactor: {
          type: 'number',
          minimum: 0.5,
          maximum: 4,
          description: 'Device pixel ratio override (0.5-4).',
        },
        mobile: {
          type: 'boolean',
          description: 'Enable mobile viewport and touch emulation.',
        },
        userAgent: {
          type: 'string',
          description: 'Optional custom User-Agent string override.',
        },
        colorScheme: {
          type: 'string',
          enum: ['light', 'dark', 'no-preference'],
          description: 'Emulate CSS prefers-color-scheme media query.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.SESSION_REPLAY,
    description:
      'Record, inspect, clear, or export an interactive HTML/JSON session replay filmstrip of browser actions and thumbnails.',
    readOnly: false,
    requiresTab: false,
    sensitive: false,
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['start', 'stop', 'status', 'export', 'clear'],
          description: 'Replay recorder command.',
        },
        captureThumbnails: {
          type: 'boolean',
          description: 'Capture compact JPEG thumbnails after recorded actions (action="start"). Defaults to true.',
        },
        format: {
          type: 'string',
          enum: ['html', 'json'],
          description: 'Export format when action="export". Defaults to "html".',
        },
        maxFrames: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          description: 'Maximum recorded frames retained in ring buffer (1-200). Defaults to 60.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.HISTORY_SEARCH,
    description:
      'Search Google Chrome browsing history by title/URL query and optional time window.',
    readOnly: true,
    requiresTab: false,
    sensitive: false,
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search text matching page titles and URLs. Defaults to "" (recent history).',
        },
        maxResults: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: 'Maximum history items to return (1-100). Defaults to 20.',
        },
        startTime: {
          type: 'number',
          description: 'Optional lower bound timestamp in milliseconds since epoch.',
        },
        endTime: {
          type: 'number',
          description: 'Optional upper bound timestamp in milliseconds since epoch.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.BOOKMARKS_SEARCH,
    description:
      'Search saved Google Chrome bookmarks by title or URL query.',
    readOnly: true,
    requiresTab: false,
    sensitive: false,
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          minLength: 1,
          description: 'Search query matching bookmark titles and URLs.',
        },
        maxResults: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: 'Maximum bookmark results to return (1-100). Defaults to 20.',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: TOOL_NAMES.REQUEST_HANDOFF,
    description:
      'Pause automation and hand the tab to the human user to complete a login, 2FA, passkey, CAPTCHA, or payment step. Focuses the tab, detaches the debugger so the infobar disappears, displays an interactive "Your turn — click Continue" card, and resumes when the user clicks Continue.',
    readOnly: false,
    requiresTab: true,
    sensitive: false,
    inputSchema: {
      type: 'object',
      properties: {
        tabId: {
          type: 'integer',
          description: 'Optional target tab ID. Defaults to the active controllable tab.',
        },
        reason: {
          type: 'string',
          enum: ['login', '2fa', 'passkey', 'captcha', 'payment', 'custom'],
          description: 'Category of manual step needed from the user. Defaults to "custom".',
        },
        message: {
          type: 'string',
          minLength: 1,
          description: 'Clear instruction shown to the user explaining what to complete before clicking Continue.',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 5000,
          maximum: 600000,
          description: 'Maximum milliseconds to wait for the user to click Continue. Defaults to 300000 (5 minutes).',
        },
      },
      required: ['message'],
      additionalProperties: false,
    },
  },
]);

export const TOOLS_BY_NAME = Object.freeze(
  Object.fromEntries(TOOLS.map((tool) => [tool.name, tool]))
);

/**
 * Returns MCP `tools/list` tool descriptors without internal policy fields.
 */
export function getMcpToolList() {
  return TOOLS.map(({ name, description, inputSchema }) => ({
    name,
    description,
    inputSchema,
  }));
}

/**
 * Build a standardized structured error object.
 * @param {string} code
 * @param {string} message
 * @param {Record<string, unknown>} [details]
 */
export function makeError(code, message, details) {
  const err = {
    code: typeof code === 'string' && code ? code : ERROR_CODES.EXECUTION_ERROR,
    message: typeof message === 'string' && message ? message : 'Unknown error',
  };
  if (details && typeof details === 'object') {
    err.details = details;
  }
  return err;
}

/**
 * Parse a frame-scoped element reference:
 * - "ref_12" -> { frameId: 0, localRef: "ref_12" }
 * - "f5_ref_12" -> { frameId: 5, localRef: "ref_12" }
 * @param {unknown} ref
 * @returns {{ frameId: number, localRef: string }}
 */
export function parseFrameRef(ref) {
  if (typeof ref !== 'string') return { frameId: 0, localRef: '' };
  const match = /^f(\d+)_(ref_\d+)$/.exec(ref);
  if (match) {
    return { frameId: Number(match[1]), localRef: match[2] };
  }
  return { frameId: 0, localRef: ref };
}

/**
 * Validate a bridge host string (loopback, IPv4, Tailscale 100.x.y.z / *.ts.net, or hostname).
 * Rejects URLs with schemes, slashes, or whitespace.
 * @param {unknown} host
 * @returns {boolean}
 */
export function isValidBridgeHost(host) {
  if (typeof host !== 'string') return false;
  const trimmed = host.trim();
  if (!trimmed || trimmed.length > 253) return false;
  if (/[\s/:@#?]/.test(trimmed)) return false;
  if (trimmed === 'localhost' || trimmed === '127.0.0.1' || trimmed === '0.0.0.0') return true;
  // IPv4
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(trimmed)) {
    return trimmed.split('.').every((n) => {
      const v = Number(n);
      return Number.isInteger(v) && v >= 0 && v <= 255;
    });
  }
  // Hostname (RFC 1123, including Tailscale MagicDNS *.ts.net)
  return /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/.test(
    trimmed
  );
}

/**
 * Detect whether a host belongs to a Tailscale tailnet (CGNAT 100.64.0.0/10 or *.ts.net).
 * @param {unknown} host
 * @returns {boolean}
 */
export function isTailscaleHost(host) {
  if (typeof host !== 'string') return false;
  const trimmed = host.trim().toLowerCase();
  if (!trimmed) return false;
  if (trimmed.endsWith('.ts.net')) return true;
  const m = /^100\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(trimmed);
  if (!m) return false;
  const second = Number(m[1]);
  const third = Number(m[2]);
  const fourth = Number(m[3]);
  return second >= 64 && second <= 127 && third <= 255 && fourth <= 255;
}

/**
 * Validate Chrome extension WebSocket Origin header.
 * Chrome extension IDs are strictly 32 lowercase characters in [a-p].
 * @param {unknown} origin
 * @returns {boolean}
 */
export function isValidChromeExtensionOrigin(origin) {
  if (typeof origin !== 'string') return false;
  return /^chrome-extension:\/\/[a-p]{32}$/.test(origin);
}

const RESTRICTED_PREFIXES = [
  'chrome://',
  'chrome-extension://',
  'chrome-search://',
  'chrome-untrusted://',
  'devtools://',
  'edge://',
  'view-source:',
];

const RESTRICTED_HOSTS = new Set([
  'chromewebstore.google.com',
]);

/**
 * Check whether a URL is a Chrome-restricted page where extensions cannot run.
 * @param {unknown} rawUrl
 * @returns {boolean}
 */
export function isRestrictedUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  const lower = rawUrl.trim().toLowerCase();
  if (lower === 'about:blank') return false;
  if (lower.startsWith('about:')) return true;
  for (const prefix of RESTRICTED_PREFIXES) {
    if (lower.startsWith(prefix)) return true;
  }
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (RESTRICTED_HOSTS.has(host)) return true;
    if (host === 'chrome.google.com' && parsed.pathname.toLowerCase().startsWith('/webstore')) {
      return true;
    }
  } catch {
    // Non-URL string; treat as non-restricted unless prefix matched above.
  }
  return false;
}

/**
 * Extract normalized lowercase hostname from a URL or bare hostname string.
 * @param {string} input
 * @returns {string}
 */
export function extractHostname(input) {
  if (typeof input !== 'string') return '';
  const trimmed = input.trim().toLowerCase();
  if (!trimmed) return '';
  try {
    if (trimmed.includes('://')) {
      return new URL(trimmed).hostname.toLowerCase();
    }
    return new URL(`https://${trimmed}`).hostname.toLowerCase();
  } catch {
    return trimmed.replace(/\/.*$/, '').replace(/:\d+$/, '');
  }
}

/**
 * Match a URL or hostname against a user blocklist domain pattern.
 * Supports:
 * - Exact domain (also matches subdomains if prefixed with "*.", otherwise exact + "www."? No: exact matches exact domain, "*.example.com" matches "example.com" AND any subdomain like "app.example.com").
 * - Simple wildcard globs with `*` (e.g. `*bank*.com`).
 * @param {string} urlOrHost
 * @param {string} pattern
 * @returns {boolean}
 */
export function matchesDomainPattern(urlOrHost, pattern) {
  const host = extractHostname(urlOrHost);
  if (!host || typeof pattern !== 'string') return false;
  const cleanPattern = pattern.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/:\d+$/, '');
  if (!cleanPattern) return false;

  if (cleanPattern.startsWith('*.')) {
    const base = cleanPattern.slice(2);
    if (!base) return false;
    return host === base || host.endsWith(`.${base}`);
  }

  if (cleanPattern.includes('*')) {
    const escaped = cleanPattern
      .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*');
    return new RegExp(`^${escaped}$`, 'i').test(host);
  }

  return host === cleanPattern;
}

/**
 * Check a URL against an array of blocklist patterns.
 * Returns the first matching pattern string, or null if allowed.
 * @param {string} url
 * @param {string[]} blocklist
 * @returns {string | null}
 */
export function findBlockedDomainMatch(url, blocklist) {
  if (!Array.isArray(blocklist) || !url) return null;
  for (const pattern of blocklist) {
    if (matchesDomainPattern(url, pattern)) {
      return pattern;
    }
  }
  return null;
}

/**
 * Lightweight zero-dependency JSON Schema validator for tool arguments.
 * @param {string} toolName
 * @param {unknown} rawArgs
 * @returns {{ ok: true, value: Record<string, unknown> } | { ok: false, error: { code: string, message: string, details?: Record<string, unknown> } }}
 */
export function validateToolArgs(toolName, rawArgs) {
  const tool = TOOLS_BY_NAME[toolName];
  if (!tool) {
    return {
      ok: false,
      error: makeError(ERROR_CODES.UNKNOWN_TOOL, `Unknown tool: ${toolName}`),
    };
  }

  const args = rawArgs === undefined || rawArgs === null ? {} : rawArgs;
  if (typeof args !== 'object' || Array.isArray(args)) {
    return {
      ok: false,
      error: makeError(ERROR_CODES.INVALID_PARAMS, `Tool "${toolName}" arguments must be a JSON object.`),
    };
  }

  const schemaErr = validateSchemaNode(args, tool.inputSchema, 'arguments');
  if (schemaErr) {
    return {
      ok: false,
      error: makeError(ERROR_CODES.INVALID_PARAMS, schemaErr, { tool: toolName }),
    };
  }

  // Tool-specific semantic cross-field invariants
  const semanticErr = validateToolSemantics(toolName, args);
  if (semanticErr) {
    return {
      ok: false,
      error: makeError(ERROR_CODES.INVALID_PARAMS, semanticErr, { tool: toolName }),
    };
  }

  return { ok: true, value: args };
}

function validateSchemaNode(value, schema, path) {
  if (!schema || typeof schema !== 'object') return null;

  if (Array.isArray(schema.oneOf)) {
    const matched = schema.oneOf.some((sub) => validateSchemaNode(value, sub, path) === null);
    if (!matched) {
      return `${path} does not match any allowed type`;
    }
    return null;
  }

  if (schema.type) {
    if (schema.type === 'object') {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return `${path} must be an object`;
      }
      const props = schema.properties || {};
      if (Array.isArray(schema.required)) {
        for (const reqKey of schema.required) {
          if (value[reqKey] === undefined) {
            return `${path}.${reqKey} is required`;
          }
        }
      }
      for (const [k, v] of Object.entries(value)) {
        if (v === undefined) continue;
        if (!Object.prototype.hasOwnProperty.call(props, k)) {
          if (schema.additionalProperties === false) {
            return `${path}.${k} is not an allowed property`;
          }
          continue;
        }
        const err = validateSchemaNode(v, props[k], `${path}.${k}`);
        if (err) return err;
      }
      return null;
    }

    if (schema.type === 'array') {
      if (!Array.isArray(value)) return `${path} must be an array`;
      if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
        return `${path} must have at least ${schema.minItems} item(s)`;
      }
      if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
        return `${path} must have at most ${schema.maxItems} item(s)`;
      }
      if (schema.items) {
        for (let i = 0; i < value.length; i++) {
          const err = validateSchemaNode(value[i], schema.items, `${path}[${i}]`);
          if (err) return err;
        }
      }
      return null;
    }

    if (schema.type === 'string') {
      if (typeof value !== 'string') return `${path} must be a string`;
      if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
        return `${path} must have length >= ${schema.minLength}`;
      }
    } else if (schema.type === 'boolean') {
      if (typeof value !== 'boolean') return `${path} must be a boolean`;
    } else if (schema.type === 'integer') {
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        return `${path} must be an integer`;
      }
    } else if (schema.type === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        return `${path} must be a finite number`;
      }
    }
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    return `${path} must be one of: ${schema.enum.join(', ')}`;
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      return `${path} must be >= ${schema.minimum}`;
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      return `${path} must be <= ${schema.maximum}`;
    }
  }

  return null;
}

function validateToolSemantics(toolName, args) {
  switch (toolName) {
    case TOOL_NAMES.TABS_CLOSE:
      if (args.tabId === undefined && (!Array.isArray(args.tabIds) || args.tabIds.length === 0)) {
        return 'chrome_tabs_close requires either tabId or tabIds';
      }
      return null;
    case TOOL_NAMES.NAVIGATE: {
      const action = args.action ?? (args.url ? 'url' : undefined);
      if (!action) {
        return 'chrome_navigate requires either action ("url"|"back"|"forward"|"reload") or url';
      }
      if (action === 'url' && !args.url) {
        return 'chrome_navigate with action "url" requires url';
      }
      return null;
    }
    case TOOL_NAMES.CLICK: {
      const hasRef = typeof args.ref === 'string' && args.ref.length > 0;
      const hasText = typeof args.text === 'string' && args.text.trim().length > 0;
      const hasSelector = typeof args.selector === 'string' && args.selector.trim().length > 0;
      const hasCoords = typeof args.x === 'number' && typeof args.y === 'number';
      if (!hasRef && !hasText && !hasSelector && !hasCoords) {
        return 'chrome_click requires ref, text, selector, or both x and y coordinates';
      }
      return null;
    }
    case TOOL_NAMES.HOVER: {
      const hasRef = typeof args.ref === 'string' && args.ref.length > 0;
      const hasText = typeof args.text === 'string' && args.text.trim().length > 0;
      const hasSelector = typeof args.selector === 'string' && args.selector.trim().length > 0;
      const hasCoords = typeof args.x === 'number' && typeof args.y === 'number';
      if (!hasRef && !hasText && !hasSelector && !hasCoords) {
        return `${toolName} requires ref, text, selector, or both x and y coordinates`;
      }
      return null;
    }
    case TOOL_NAMES.FORM_INPUT: {
      const hasRef = typeof args.ref === 'string' && args.ref.length > 0;
      const hasSelector = typeof args.selector === 'string' && args.selector.trim().length > 0;
      if (!hasRef && !hasSelector) {
        return 'chrome_form_input requires ref or selector';
      }
      return null;
    }
    case TOOL_NAMES.FIND: {
      if (!args.query && !args.role && !args.selector) {
        return 'chrome_find requires at least one of query, role, or selector';
      }
      return null;
    }
    case TOOL_NAMES.SCROLL: {
      const hasAny =
        args.direction !== undefined ||
        args.deltaX !== undefined ||
        args.deltaY !== undefined ||
        args.to !== undefined ||
        (args.ref !== undefined && args.intoView === true);
      if (!hasAny) {
        return 'chrome_scroll requires direction, deltaX/deltaY, to ("top"|"bottom"), or ref with intoView=true';
      }
      return null;
    }
    case TOOL_NAMES.WAIT: {
      const hasAny =
        args.ms !== undefined ||
        args.selector !== undefined ||
        args.text !== undefined ||
        args.textGone !== undefined ||
        args.urlIncludes !== undefined;
      if (!hasAny) {
        return 'chrome_wait requires at least one of ms, selector, text, textGone, or urlIncludes';
      }
      return null;
    }
    case TOOL_NAMES.BATCH: {
      if (!Array.isArray(args.steps) || args.steps.length < 1 || args.steps.length > 20) {
        return 'chrome_batch requires steps array with 1 to 20 items';
      }
      for (let i = 0; i < args.steps.length; i++) {
        const step = args.steps[i];
        if (step.action === TOOL_NAMES.BATCH) {
          return `arguments.steps[${i}].action cannot be nested "${TOOL_NAMES.BATCH}"`;
        }
        if (step.action === TOOL_NAMES.STATUS) {
          return `arguments.steps[${i}].action cannot be "${TOOL_NAMES.STATUS}"`;
        }
        if (step.action === TOOL_NAMES.SESSION_REPLAY) {
          return `arguments.steps[${i}].action cannot be "${TOOL_NAMES.SESSION_REPLAY}"`;
        }
        if (step.action === TOOL_NAMES.REQUEST_HANDOFF) {
          return `arguments.steps[${i}].action cannot be "${TOOL_NAMES.REQUEST_HANDOFF}"`;
        }
        const stepTool = TOOLS_BY_NAME[step.action];
        if (!stepTool) {
          return `arguments.steps[${i}].action is unknown tool "${step.action}"`;
        }
        const rawStepParams = step.params === undefined ? {} : step.params;
        if (typeof rawStepParams !== 'object' || rawStepParams === null || Array.isArray(rawStepParams)) {
          return `arguments.steps[${i}].params must be an object`;
        }
        const supportsTabId =
          stepTool.inputSchema?.properties &&
          Object.prototype.hasOwnProperty.call(stepTool.inputSchema.properties, 'tabId');
        const effectiveStepParams =
          args.tabId !== undefined && rawStepParams.tabId === undefined && supportsTabId
            ? { tabId: args.tabId, ...rawStepParams }
            : rawStepParams;
        const stepCheck = validateToolArgs(step.action, effectiveStepParams);
        if (!stepCheck.ok) {
          return `arguments.steps[${i}] (${step.action}): ${stepCheck.error.message}`;
        }
      }
      return null;
    }
    case TOOL_NAMES.UPLOAD_FILE: {
      const hasRef = typeof args.ref === 'string' && args.ref.trim().length > 0;
      const hasSelector = typeof args.selector === 'string' && args.selector.trim().length > 0;
      if (!hasRef && !hasSelector) {
        return 'chrome_upload_file requires either ref or selector';
      }
      if (!Array.isArray(args.files) || args.files.length === 0) {
        return 'chrome_upload_file requires a non-empty files array';
      }
      for (let i = 0; i < args.files.length; i++) {
        if (typeof args.files[i] !== 'string' || args.files[i].trim().length === 0) {
          return `arguments.files[${i}] must be a non-empty file path string`;
        }
      }
      return null;
    }
    case TOOL_NAMES.DRAG: {
      const hasFromRef = typeof args.fromRef === 'string' && args.fromRef.length > 0;
      const hasFromCoords = typeof args.fromX === 'number' && typeof args.fromY === 'number';
      if (!hasFromRef && !hasFromCoords) {
        return 'chrome_drag requires either fromRef or both fromX and fromY coordinates';
      }
      const hasToRef = typeof args.toRef === 'string' && args.toRef.length > 0;
      const hasToCoords = typeof args.toX === 'number' && typeof args.toY === 'number';
      if (!hasToRef && !hasToCoords) {
        return 'chrome_drag requires either toRef or both toX and toY coordinates';
      }
      return null;
    }
    default:
      return null;
  }
}

/**
 * Create a JSON-serializable envelope for WS or IPC messages.
 * @param {string} type
 * @param {Record<string, unknown>} [fields]
 */
export function makeMessage(type, fields = {}) {
  return { type, ...fields };
}

/**
 * Safely parse one NDJSON line or JSON frame.
 * @param {string} raw
 * @returns {{ ok: true, value: any } | { ok: false, error: string }}
 */
export function safeJsonParse(raw) {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Payload is not a string' };
  }
  try {
    const value = JSON.parse(raw);
    if (value === null || typeof value !== 'object') {
      return { ok: false, error: 'JSON message must be an object' };
    }
    return { ok: true, value };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Invalid JSON' };
  }
}

/**
 * Format an action response (ok/error) into a canonical MCP `tools/call` result object.
 * Handles native MCP `image` content blocks for `chrome_screenshot`.
 *
 * @param {string} toolName
 * @param {{ ok: boolean, data?: any, error?: { code: string, message: string, details?: any } }} response
 * @returns {{ content: Array<{ type: 'text', text: string } | { type: 'image', data: string, mimeType: string }>, isError?: boolean }}
 */
export function formatMcpToolResult(toolName, response) {
  if (!response || !response.ok) {
    const err = response?.error || makeError(ERROR_CODES.EXECUTION_ERROR, 'Action failed without details');
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            error: err.code || ERROR_CODES.EXECUTION_ERROR,
            message: err.message || 'Action failed',
            ...(err.details ? { details: err.details } : {}),
          }),
        },
      ],
    };
  }

  const data = response.data ?? {};

  if (
    toolName === TOOL_NAMES.SCREENSHOT &&
    typeof data.base64 === 'string' &&
    data.base64.length > 0
  ) {
    const { base64, mimeType = 'image/jpeg', ...meta } = data;
    return {
      content: [
        {
          type: 'image',
          data: base64,
          mimeType,
        },
        {
          type: 'text',
          text: JSON.stringify(meta),
        },
      ],
    };
  }

  return {
    content: [
      {
        type: 'text',
        text: typeof data === 'string' ? data : JSON.stringify(data),
      },
    ],
  };
}
