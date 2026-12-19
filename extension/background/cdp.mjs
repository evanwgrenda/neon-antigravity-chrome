/**
 * Antigravity Chrome — Lazy Chrome DevTools Protocol (CDP) Controller
 *
 * Responsibilities:
 * - Lazy `chrome.debugger.attach({ tabId }, '1.3')` with parallel non-blocking
 *   `Runtime.enable`, `Network.enable`, and `Page.enable`
 * - Per-tab 500-entry console & header-redacted network ring buffers
 * - Network response body retrieval (`includeBody: true`, text-like MIME filtering & truncation)
 * - Native JS dialog tracking (`Page.javascriptDialogOpening`/`Closed`) & `cdpHandleDialog`
 * - File upload via `DOM.setFileInputFiles`, smooth drag-and-drop (`cdpDrag`),
 *   and device/viewport/colorScheme emulation (`cdpEmulate`)
 * - Pipelined trusted CDP input, fast JPEG screenshots, and `Runtime.evaluate`
 * - Idle auto-detach (`DEBUGGER_IDLE_DETACH_MS`) + immediate `detachAll()` on Pause/Stop
 */

import {
  DEBUGGER_IDLE_DETACH_MS,
  ERROR_CODES,
  MAX_LOG_BUFFER_ENTRIES,
} from '../shared/protocol.mjs';

const DEBUGGER_PROTOCOL_VERSION = '1.3';
const MAX_FULLPAGE_DIMENSION = 16384;
const DEFAULT_SCREENSHOT_FORMAT = 'jpeg';
const DEFAULT_SCREENSHOT_QUALITY = 75;
const DEFAULT_MAX_BODY_CHARS = 4096;

const REDACTED_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-auth-token',
]);

const MODIFIER_BITS = Object.freeze({
  Alt: 1,
  Control: 2,
  Meta: 4,
  Shift: 8,
});

const MOUSE_BUTTON_MASK = Object.freeze({
  left: 1,
  right: 2,
  middle: 4,
});

export const EMULATION_PRESETS = Object.freeze({
  mobile: Object.freeze({ width: 390, height: 844, deviceScaleFactor: 3, mobile: true }),
  tablet: Object.freeze({ width: 820, height: 1180, deviceScaleFactor: 2, mobile: true }),
  desktop: Object.freeze({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }),
});

const SPECIAL_KEYS = Object.freeze({
  Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 },
  Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
  ' ': { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
  Home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 },
  End: { key: 'End', code: 'End', windowsVirtualKeyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34 },
  Insert: { key: 'Insert', code: 'Insert', windowsVirtualKeyCode: 45 },
  Shift: { key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 },
  Control: { key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17 },
  Alt: { key: 'Alt', code: 'AltLeft', windowsVirtualKeyCode: 18 },
  Meta: { key: 'Meta', code: 'MetaLeft', windowsVirtualKeyCode: 91 },
});

const PUNCTUATION_KEYS = Object.freeze({
  '-': { code: 'Minus', vk: 189 },
  _: { code: 'Minus', vk: 189 },
  '=': { code: 'Equal', vk: 187 },
  '+': { code: 'Equal', vk: 187 },
  '[': { code: 'BracketLeft', vk: 219 },
  '{': { code: 'BracketLeft', vk: 219 },
  ']': { code: 'BracketRight', vk: 221 },
  '}': { code: 'BracketRight', vk: 221 },
  '\\': { code: 'Backslash', vk: 220 },
  '|': { code: 'Backslash', vk: 220 },
  ';': { code: 'Semicolon', vk: 186 },
  ':': { code: 'Semicolon', vk: 186 },
  "'": { code: 'Quote', vk: 222 },
  '"': { code: 'Quote', vk: 222 },
  ',': { code: 'Comma', vk: 188 },
  '<': { code: 'Comma', vk: 188 },
  '.': { code: 'Period', vk: 190 },
  '>': { code: 'Period', vk: 190 },
  '/': { code: 'Slash', vk: 191 },
  '?': { code: 'Slash', vk: 191 },
  '`': { code: 'Backquote', vk: 192 },
  '~': { code: 'Backquote', vk: 192 },
});

/**
 * @typedef {{
 *   tabId: number,
 *   type: string,
 *   message: string,
 *   url: string,
 *   defaultPrompt: string,
 *   hasBrowserHandler: boolean,
 *   ts: number,
 * }} PendingDialog
 *
 * @typedef {{
 *   attached: boolean,
 *   attachingPromise: Promise<void> | null,
 *   domainsReadyPromise: Promise<void> | null,
 *   idleTimer: ReturnType<typeof setTimeout> | null,
 *   consoleBuffer: Array<Record<string, unknown>>,
 *   networkBuffer: Array<Record<string, unknown>>,
 *   networkByRequestId: Map<string, Record<string, unknown>>,
 *   pendingDialog: PendingDialog | null,
 * }} TabCdpSession
 */

/** @type {Map<number, TabCdpSession>} */
const tabSessions = new Map();
let listenersInitialized = false;
let cdpEventHooks = { onDialogChange: null };

function codedError(code, message, details) {
  const err = new Error(message);
  err.code = code;
  if (details && typeof details === 'object') {
    err.details = details;
  }
  return err;
}

function getOrCreateSession(tabId) {
  let session = tabSessions.get(tabId);
  if (!session) {
    session = {
      attached: false,
      attachingPromise: null,
      domainsReadyPromise: null,
      domainPromises: new Map(),
      idleTimer: null,
      consoleBuffer: [],
      networkBuffer: [],
      networkByRequestId: new Map(),
      pendingDialog: null,
    };
    tabSessions.set(tabId, session);
  }
  return session;
}

/**
 * Return true when `chrome.debugger` is currently attached to `tabId`.
 * @param {number} tabId
 * @returns {boolean}
 */
export function isDebuggerAttached(tabId) {
  return Boolean(tabSessions.get(tabId)?.attached);
}

/**
 * Register optional event callbacks (e.g. `onDialogChange`) from the service worker.
 * @param {{ onDialogChange?: (tabId: number, dialog: PendingDialog | null) => void }} hooks
 */
export function setCdpEventHooks(hooks = {}) {
  cdpEventHooks = { ...cdpEventHooks, ...hooks };
}

/**
 * Return the active pending JS dialog for `tabId` (or the first open dialog across all tabs).
 * @param {number} [tabId]
 * @returns {PendingDialog | null}
 */
export function getPendingDialog(tabId) {
  if (typeof tabId === 'number') {
    return tabSessions.get(tabId)?.pendingDialog ?? null;
  }
  for (const session of tabSessions.values()) {
    if (session.pendingDialog) {
      return session.pendingDialog;
    }
  }
  return null;
}

/**
 * Redact sensitive auth and cookie headers before storing or returning them.
 * @param {Record<string, unknown> | undefined} headers
 * @returns {Record<string, string> | undefined}
 */
export function redactHeaders(headers) {
  if (!headers || typeof headers !== 'object') return undefined;
  const out = {};
  for (const [key, val] of Object.entries(headers)) {
    if (REDACTED_HEADER_NAMES.has(key.toLowerCase())) {
      out[key] = '[REDACTED]';
    } else {
      out[key] = val === undefined || val === null ? '' : String(val);
    }
  }
  return out;
}

/**
 * Determine whether a MIME type represents text/JSON/XML/JS content safe to inspect as text.
 * @param {string} mimeType
 * @returns {boolean}
 */
export function isTextLikeMimeType(mimeType) {
  if (typeof mimeType !== 'string' || !mimeType.trim()) return false;
  const lower = mimeType.split(';')[0].trim().toLowerCase();
  if (lower.startsWith('text/')) return true;
  return (
    lower.includes('json') ||
    lower.includes('xml') ||
    lower.includes('javascript') ||
    lower.includes('ecmascript') ||
    lower.includes('x-www-form-urlencoded') ||
    lower.includes('graphql')
  );
}

function normalizeConsoleLevel(cdpType) {
  switch (cdpType) {
    case 'error':
    case 'assert':
      return 'error';
    case 'warning':
      return 'warn';
    case 'info':
      return 'info';
    case 'debug':
    case 'trace':
      return 'debug';
    default:
      return 'log';
  }
}

function formatRemoteObjectArg(arg) {
  if (!arg || typeof arg !== 'object') return String(arg ?? '');
  if (arg.type === 'undefined') return 'undefined';
  if (arg.subtype === 'null') return 'null';
  if ('value' in arg) {
    if (typeof arg.value === 'string') return arg.value;
    try {
      return JSON.stringify(arg.value);
    } catch {
      return String(arg.value);
    }
  }
  if (typeof arg.unserializableValue === 'string') return arg.unserializableValue;
  if (arg.preview && Array.isArray(arg.preview.properties)) {
    const props = arg.preview.properties
      .slice(0, 8)
      .map((p) => `${p.name}: ${p.value ?? p.type}`)
      .join(', ');
    const suffix = arg.preview.overflow ? ', …' : '';
    return arg.subtype === 'array' ? `[${props}${suffix}]` : `{${props}${suffix}}`;
  }
  return arg.description || arg.className || `[${arg.type || 'object'}]`;
}

function pushRing(buffer, item, maxEntries = MAX_LOG_BUFFER_ENTRIES) {
  buffer.push(item);
  if (buffer.length > maxEntries) {
    return buffer.shift();
  }
  return undefined;
}

function handleDebuggerEvent(source, method, params = {}) {
  const tabId = source?.tabId;
  if (typeof tabId !== 'number') return;
  const session = tabSessions.get(tabId);
  if (!session) return;

  if (method === 'Page.javascriptDialogOpening') {
    session.pendingDialog = {
      tabId,
      type: typeof params.type === 'string' ? params.type : 'alert',
      message: typeof params.message === 'string' ? params.message : '',
      url: typeof params.url === 'string' ? params.url : '',
      defaultPrompt: typeof params.defaultPrompt === 'string' ? params.defaultPrompt : '',
      hasBrowserHandler: Boolean(params.hasBrowserHandler),
      ts: Date.now(),
    };
    cdpEventHooks.onDialogChange?.(tabId, session.pendingDialog);
    return;
  }

  if (method === 'Page.javascriptDialogClosed') {
    if (session.pendingDialog !== null) {
      session.pendingDialog = null;
      cdpEventHooks.onDialogChange?.(tabId, null);
    }
    return;
  }

  if (method === 'Runtime.consoleAPICalled') {
    const formattedArgs = Array.isArray(params.args)
      ? params.args.map(formatRemoteObjectArg)
      : [];
    const topFrame = params.stackTrace?.callFrames?.[0];
    const entry = {
      ts: Date.now(),
      level: normalizeConsoleLevel(params.type),
      text: formattedArgs.join(' '),
      args: formattedArgs,
      source: 'console',
      ...(topFrame?.lineNumber !== undefined ? { line: topFrame.lineNumber + 1 } : {}),
      ...(topFrame?.url ? { url: topFrame.url } : {}),
    };
    pushRing(session.consoleBuffer, entry);
    return;
  }

  if (method === 'Runtime.exceptionThrown') {
    const details = params.exceptionDetails || {};
    const text =
      details.exception?.description ||
      details.exception?.value ||
      details.text ||
      'Uncaught exception';
    const entry = {
      ts: Date.now(),
      level: 'error',
      text: String(text),
      source: 'exception',
      ...(details.lineNumber !== undefined ? { line: details.lineNumber + 1 } : {}),
      ...(details.url ? { url: details.url } : {}),
    };
    pushRing(session.consoleBuffer, entry);
    return;
  }

  if (method === 'Network.requestWillBeSent') {
    const requestId = params.requestId;
    if (!requestId) return;
    const entry = {
      requestId,
      ts: Date.now(),
      _startTimestamp: typeof params.timestamp === 'number' ? params.timestamp : null,
      method: params.request?.method || 'GET',
      url: params.request?.url || '',
      resourceType: params.type || 'Other',
      requestHeaders: redactHeaders(params.request?.headers),
      failed: false,
    };
    const evicted = pushRing(session.networkBuffer, entry);
    if (evicted?.requestId && session.networkByRequestId.get(evicted.requestId) === evicted) {
      session.networkByRequestId.delete(evicted.requestId);
    }
    session.networkByRequestId.set(requestId, entry);
    return;
  }

  if (method === 'Network.responseReceived') {
    const entry = session.networkByRequestId.get(params.requestId);
    if (!entry) return;
    const resp = params.response || {};
    entry.status = resp.status;
    entry.statusText = resp.statusText || '';
    entry.mimeType = resp.mimeType || '';
    entry.responseHeaders = redactHeaders(resp.headers);
    if (typeof resp.status === 'number' && resp.status >= 400) {
      entry.failed = true;
    }
    return;
  }

  if (method === 'Network.loadingFinished') {
    const entry = session.networkByRequestId.get(params.requestId);
    if (!entry) return;
    if (typeof params.timestamp === 'number' && typeof entry._startTimestamp === 'number') {
      entry.durationMs = Math.max(0, Math.round((params.timestamp - entry._startTimestamp) * 1000));
    }
    return;
  }

  if (method === 'Network.loadingFailed') {
    const entry = session.networkByRequestId.get(params.requestId);
    if (!entry) return;
    entry.failed = true;
    entry.errorText = params.errorText || (params.canceled ? 'Canceled' : 'Failed');
    if (typeof params.timestamp === 'number' && typeof entry._startTimestamp === 'number') {
      entry.durationMs = Math.max(0, Math.round((params.timestamp - entry._startTimestamp) * 1000));
    }
  }
}

function handleDebuggerDetach(source) {
  const tabId = source?.tabId;
  if (typeof tabId !== 'number') return;
  const session = tabSessions.get(tabId);
  if (!session) return;
  session.attached = false;
  session.domainsReadyPromise = null;
  session.domainPromises?.clear();
  if (session.pendingDialog !== null) {
    session.pendingDialog = null;
    cdpEventHooks.onDialogChange?.(tabId, null);
  }
  if (session.idleTimer !== null) {
    clearTimeout(session.idleTimer);
    session.idleTimer = null;
  }
}

function handleTabRemoved(tabId) {
  const session = tabSessions.get(tabId);
  if (!session) return;
  if (session.idleTimer !== null) {
    clearTimeout(session.idleTimer);
    session.idleTimer = null;
  }
  const hadDialog = session.pendingDialog !== null;
  session.attached = false;
  session.domainsReadyPromise = null;
  session.domainPromises?.clear();
  session.pendingDialog = null;
  tabSessions.delete(tabId);
  if (hadDialog) {
    cdpEventHooks.onDialogChange?.(tabId, null);
  }
}

/**
 * Register global `chrome.debugger` and `chrome.tabs.onRemoved` listeners once.
 */
export function initCdpListeners() {
  if (listenersInitialized) return;
  listenersInitialized = true;

  if (chrome.debugger?.onEvent) {
    chrome.debugger.onEvent.addListener(handleDebuggerEvent);
  }
  if (chrome.debugger?.onDetach) {
    chrome.debugger.onDetach.addListener(handleDebuggerDetach);
  }
  if (chrome.tabs?.onRemoved) {
    chrome.tabs.onRemoved.addListener(handleTabRemoved);
  }
}

function resetIdleTimer(tabId) {
  const session = tabSessions.get(tabId);
  if (!session || !session.attached) return;
  if (session.idleTimer !== null) {
    clearTimeout(session.idleTimer);
  }
  session.idleTimer = setTimeout(() => {
    session.idleTimer = null;
    void detachTab(tabId);
  }, DEBUGGER_IDLE_DETACH_MS);
  session.idleTimer.unref?.();
}

function ensureDomains(tabId, session, domains = ['Page']) {
  const promises = [];
  for (const domain of domains) {
    let p = session.domainPromises.get(domain);
    if (!p) {
      p = chrome.debugger.sendCommand({ tabId }, `${domain}.enable`).catch(() => {});
      session.domainPromises.set(domain, p);
    }
    promises.push(p);
  }
  if (promises.length === 0) return null;
  const batch = promises.length === 1 ? promises[0] : Promise.all(promises).then(() => undefined);
  session.domainsReadyPromise = batch;
  return batch;
}

/**
 * Lazily attach `chrome.debugger` (CDP 1.3) to `tabId` and enable only the requested
 * CDP domains on demand (defaulting to `'Page'` for dialog tracking without unnecessary
 * `Network.enable` / `Runtime.enable` overhead on input-only commands).
 *
 * @param {number} tabId
 * @param {{ awaitDomains?: boolean, domains?: Array<'Page' | 'Runtime' | 'Network'> }} [options]
 */
export async function ensureAttached(tabId, options = {}) {
  initCdpListeners();
  const session = getOrCreateSession(tabId);
  const domains = Array.isArray(options.domains) ? options.domains : ['Page'];

  if (session.attached) {
    resetIdleTimer(tabId);
    const domainPromise = ensureDomains(tabId, session, domains);
    if (options.awaitDomains && domainPromise) {
      await domainPromise;
    }
    return session;
  }

  if (session.attachingPromise) {
    await session.attachingPromise;
    resetIdleTimer(tabId);
    const domainPromise = ensureDomains(tabId, session, domains);
    if (options.awaitDomains && domainPromise) {
      await domainPromise;
    }
    return session;
  }

  session.attachingPromise = (async () => {
    try {
      await chrome.debugger.attach({ tabId }, DEBUGGER_PROTOCOL_VERSION);
      session.attached = true;
    } catch (err) {
      session.attached = false;
      throw codedError(
        ERROR_CODES.DEBUGGER_ATTACH_FAILED,
        `Failed to attach Chrome debugger to tab ${tabId}: ${err instanceof Error ? err.message : String(err)}`,
        { tabId }
      );
    }

    ensureDomains(tabId, session, domains);
    resetIdleTimer(tabId);
  })();

  try {
    await session.attachingPromise;
    if (options.awaitDomains && session.domainsReadyPromise) {
      await session.domainsReadyPromise;
    }
    return session;
  } finally {
    session.attachingPromise = null;
  }
}

async function rawCdpSend(tabId, method, params = {}) {
  try {
    return await chrome.debugger.sendCommand({ tabId }, method, params);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/not attached|detached|target closed/i.test(msg)) {
      const session = tabSessions.get(tabId);
      if (session) {
        session.attached = false;
        session.domainsReadyPromise = null;
        session.domainPromises?.clear();
      }
      throw codedError(ERROR_CODES.DEBUGGER_ATTACH_FAILED, `Debugger detached on tab ${tabId}: ${msg}`, { tabId });
    }
    throw err;
  }
}

/**
 * Send a raw CDP command to `tabId`, lazily attaching if needed.
 * @param {number} tabId
 * @param {string} method
 * @param {Record<string, unknown>} [params]
 */
export async function sendCdpCommand(tabId, method, params = {}) {
  await ensureAttached(tabId);
  resetIdleTimer(tabId);
  return rawCdpSend(tabId, method, params);
}

/**
 * Detach debugger from a specific tab.
 * @param {number} tabId
 */
export async function detachTab(tabId) {
  const session = tabSessions.get(tabId);
  if (session?.idleTimer !== null && session?.idleTimer !== undefined) {
    clearTimeout(session.idleTimer);
    session.idleTimer = null;
  }
  const wasAttached = Boolean(session?.attached);
  const hadDialog = Boolean(session?.pendingDialog);
  if (session) {
    session.attached = false;
    session.domainsReadyPromise = null;
    session.domainPromises?.clear();
    session.pendingDialog = null;
  }
  if (hadDialog) {
    cdpEventHooks.onDialogChange?.(tabId, null);
  }
  if (wasAttached && chrome.debugger?.detach) {
    try {
      await chrome.debugger.detach({ tabId });
    } catch {
      // Already detached or tab closed
    }
  }
}

/**
 * Immediately detach all attached tabs (e.g., on Pause or Emergency Stop).
 */
export async function detachAll() {
  const tabIds = [];
  for (const [tabId, session] of tabSessions.entries()) {
    if (session.idleTimer !== null) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
    if (session.attached) {
      tabIds.push(tabId);
    }
  }
  await Promise.all(tabIds.map((id) => detachTab(id)));
}

function modifiersToBitmask(modifiers = []) {
  let mask = 0;
  if (!Array.isArray(modifiers)) return mask;
  for (const mod of modifiers) {
    if (MODIFIER_BITS[mod]) {
      mask |= MODIFIER_BITS[mod];
    }
  }
  return mask;
}

function getKeyDefinition(key) {
  if (SPECIAL_KEYS[key]) {
    return { ...SPECIAL_KEYS[key] };
  }

  const fMatch = /^F([1-9]|1[0-2])$/.exec(key);
  if (fMatch) {
    const num = Number(fMatch[1]);
    return { key, code: key, windowsVirtualKeyCode: 111 + num };
  }

  if (key.length === 1) {
    const upper = key.toUpperCase();
    const charCode = upper.charCodeAt(0);
    if (charCode >= 65 && charCode <= 90) {
      return {
        key,
        code: `Key${upper}`,
        windowsVirtualKeyCode: charCode,
        text: key,
      };
    }
    if (charCode >= 48 && charCode <= 57) {
      return {
        key,
        code: `Digit${key}`,
        windowsVirtualKeyCode: charCode,
        text: key,
      };
    }
    if (PUNCTUATION_KEYS[key]) {
      const p = PUNCTUATION_KEYS[key];
      return {
        key,
        code: p.code,
        windowsVirtualKeyCode: p.vk,
        text: key,
      };
    }
    return {
      key,
      code: '',
      windowsVirtualKeyCode: charCode,
      text: key,
    };
  }

  return { key, code: key, windowsVirtualKeyCode: 0 };
}

function getEditingCommands(key, modifiers = []) {
  const hasPrimary = modifiers.includes('Meta') || modifiers.includes('Control');
  if (!hasPrimary || typeof key !== 'string') return undefined;
  const lower = key.toLowerCase();
  const hasShift = modifiers.includes('Shift');
  if (lower === 'a') return ['selectAll'];
  if (lower === 'c') return ['copy'];
  if (lower === 'v') return ['paste'];
  if (lower === 'x') return ['cut'];
  if (lower === 'z') return [hasShift ? 'redo' : 'undo'];
  return undefined;
}

function buildKeyEventPair(key, modifiers = []) {
  const def = getKeyDefinition(key);
  const modBits = modifiersToBitmask(modifiers);
  const hasNonShiftMod = modifiers.some((m) => m === 'Control' || m === 'Meta' || m === 'Alt');
  const commands = getEditingCommands(key, modifiers);
  const isPrintable = Boolean(def.text) && !hasNonShiftMod;

  const keyDown = {
    type: isPrintable ? 'keyDown' : 'rawKeyDown',
    key: def.key,
    code: def.code || undefined,
    windowsVirtualKeyCode: def.windowsVirtualKeyCode || undefined,
    nativeVirtualKeyCode: def.windowsVirtualKeyCode || undefined,
    modifiers: modBits,
    ...(isPrintable ? { text: def.text, unmodifiedText: def.text } : {}),
    ...(commands ? { commands } : {}),
  };

  const keyUp = {
    type: 'keyUp',
    key: def.key,
    code: def.code || undefined,
    windowsVirtualKeyCode: def.windowsVirtualKeyCode || undefined,
    nativeVirtualKeyCode: def.windowsVirtualKeyCode || undefined,
    modifiers: modBits,
  };

  return [keyDown, keyUp];
}

/**
 * Perform a trusted CDP mouse click.
 * Pipelines mouseMoved + mousePressed + mouseReleased in FIFO order on the CDP session.
 */
export async function cdpClick(tabId, { x, y, button = 'left', clickCount = 1, modifiers = [] }) {
  await ensureAttached(tabId);
  resetIdleTimer(tabId);

  const modBits = modifiersToBitmask(modifiers);
  const buttonMask = MOUSE_BUTTON_MASK[button] ?? 1;

  const cmds = [
    rawCdpSend(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
      modifiers: modBits,
      pointerType: 'mouse',
    }),
  ];

  for (let i = 1; i <= clickCount; i++) {
    cmds.push(
      rawCdpSend(tabId, 'Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x,
        y,
        button,
        buttons: buttonMask,
        clickCount: i,
        modifiers: modBits,
        pointerType: 'mouse',
      }),
      rawCdpSend(tabId, 'Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x,
        y,
        button,
        buttons: 0,
        clickCount: i,
        modifiers: modBits,
        pointerType: 'mouse',
      })
    );
  }

  await Promise.all(cmds);
}

/**
 * Perform a trusted CDP mouse hover (`mouseMoved`).
 */
export async function cdpHover(tabId, { x, y }) {
  await sendCdpCommand(tabId, 'Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x,
    y,
    pointerType: 'mouse',
  });
}

/**
 * Perform a trusted CDP drag-and-drop with smoothly interpolated intermediate `mouseMoved` steps.
 */
export async function cdpDrag(
  tabId,
  { fromX, fromY, toX, toY, steps = 10, button = 'left', stepDelayMs = 10 }
) {
  await ensureAttached(tabId);
  resetIdleTimer(tabId);

  const numSteps = Math.max(1, Math.min(50, Math.round(Number(steps) || 10)));
  const buttonMask = MOUSE_BUTTON_MASK[button] ?? 1;
  const delay = typeof stepDelayMs === 'number' && stepDelayMs >= 0 ? stepDelayMs : 10;

  await rawCdpSend(tabId, 'Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: fromX,
    y: fromY,
    pointerType: 'mouse',
  });

  await rawCdpSend(tabId, 'Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: fromX,
    y: fromY,
    button,
    buttons: buttonMask,
    clickCount: 1,
    pointerType: 'mouse',
  });

  for (let i = 1; i <= numSteps; i++) {
    const t = i / numSteps;
    const cx = Math.round(fromX + (toX - fromX) * t);
    const cy = Math.round(fromY + (toY - fromY) * t);
    if (delay > 0) {
      await new Promise((r) => setTimeout(r, delay));
    }
    await rawCdpSend(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: cx,
      y: cy,
      button,
      buttons: buttonMask,
      pointerType: 'mouse',
    });
  }

  await rawCdpSend(tabId, 'Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: toX,
    y: toY,
    button,
    buttons: 0,
    clickCount: 1,
    pointerType: 'mouse',
  });

  return {
    tabId,
    from: { x: fromX, y: fromY },
    to: { x: toX, y: toY },
    steps: numSteps,
    button,
    method: 'cdp',
  };
}

/**
 * Perform a trusted CDP wheel scroll (`mouseWheel`).
 */
export async function cdpScroll(tabId, { x, y, deltaX = 0, deltaY = 0 }) {
  await sendCdpCommand(tabId, 'Input.dispatchMouseEvent', {
    type: 'mouseWheel',
    x,
    y,
    deltaX,
    deltaY,
  });
}

/**
 * Dispatch a trusted CDP key press or shortcut combination.
 */
export async function cdpKey(tabId, { key, modifiers = [], repeat = 1 }) {
  await ensureAttached(tabId);
  resetIdleTimer(tabId);

  const [keyDown, keyUp] = buildKeyEventPair(key, modifiers);
  const cmds = [];
  for (let i = 0; i < repeat; i++) {
    cmds.push(
      rawCdpSend(tabId, 'Input.dispatchKeyEvent', keyDown),
      rawCdpSend(tabId, 'Input.dispatchKeyEvent', keyUp)
    );
  }
  await Promise.all(cmds);
}

/**
 * Clear the currently focused text control via trusted CDP selectAll + Backspace.
 */
export async function cdpClearFocused(tabId) {
  await ensureAttached(tabId);
  resetIdleTimer(tabId);

  const [bsDown, bsUp] = buildKeyEventPair('Backspace', []);
  await Promise.all([
    rawCdpSend(tabId, 'Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: 'a',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
      modifiers: MODIFIER_BITS.Meta,
      commands: ['selectAll'],
    }),
    rawCdpSend(tabId, 'Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'a',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
      modifiers: MODIFIER_BITS.Meta,
    }),
    rawCdpSend(tabId, 'Input.dispatchKeyEvent', bsDown),
    rawCdpSend(tabId, 'Input.dispatchKeyEvent', bsUp),
  ]);
}

/**
 * Type text via trusted CDP `Input.insertText` (and `Enter` for newlines), optionally with delay.
 */
export async function cdpType(tabId, { text, delayMs = 0 }) {
  if (!text) return;
  await ensureAttached(tabId);
  resetIdleTimer(tabId);

  if (delayMs > 0) {
    const [enterDown, enterUp] = buildKeyEventPair('Enter', []);
    for (const ch of text) {
      if (ch === '\n') {
        await Promise.all([
          rawCdpSend(tabId, 'Input.dispatchKeyEvent', enterDown),
          rawCdpSend(tabId, 'Input.dispatchKeyEvent', enterUp),
        ]);
      } else {
        await rawCdpSend(tabId, 'Input.insertText', { text: ch });
      }
      await new Promise((r) => setTimeout(r, delayMs));
    }
    return;
  }

  const lines = text.split('\n');
  if (lines.length === 1) {
    await rawCdpSend(tabId, 'Input.insertText', { text: lines[0] });
    return;
  }

  const [enterDown, enterUp] = buildKeyEventPair('Enter', []);
  const cmds = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].length > 0) {
      cmds.push(rawCdpSend(tabId, 'Input.insertText', { text: lines[i] }));
    }
    if (i < lines.length - 1) {
      cmds.push(
        rawCdpSend(tabId, 'Input.dispatchKeyEvent', enterDown),
        rawCdpSend(tabId, 'Input.dispatchKeyEvent', enterUp)
      );
    }
  }
  await Promise.all(cmds);
}

/**
 * Attach local files to a `<input type="file">` via CDP `DOM.setFileInputFiles`.
 * Resolves the element deeply across Shadow DOM and same-origin iframes via `Runtime.evaluate`.
 */
export async function cdpSetFileInputFiles(tabId, { selector, files }) {
  await ensureAttached(tabId, { awaitDomains: true });
  resetIdleTimer(tabId);

  const safeSel = JSON.stringify(String(selector));
  const finderExpr = `(() => {
    const sel = ${safeSel};
    const findInRoot = (root) => {
      if (!root || typeof root.querySelector !== 'function') return null;
      const direct = root.querySelector(sel);
      if (direct) return direct;
      const all = root.querySelectorAll('*');
      for (const el of all) {
        if (el.shadowRoot) {
          const hit = findInRoot(el.shadowRoot);
          if (hit) return hit;
        }
        if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
          try {
            if (el.contentDocument) {
              const hit = findInRoot(el.contentDocument);
              if (hit) return hit;
            }
          } catch {}
        }
      }
      return null;
    };
    const found = findInRoot(document);
    if (!found) return null;
    if (found.tagName === 'INPUT' && (found.type || '').toLowerCase() === 'file') return found;
    if (found.tagName === 'LABEL' && found.control && found.control.tagName === 'INPUT' && (found.control.type || '').toLowerCase() === 'file') {
      return found.control;
    }
    if (typeof found.querySelector === 'function') {
      const nested = found.querySelector('input[type="file"]');
      if (nested) return nested;
    }
    return found;
  })()`;

  const evalRes = await rawCdpSend(tabId, 'Runtime.evaluate', {
    expression: finderExpr,
    returnByValue: false,
  });

  const objectId = evalRes?.result?.objectId;
  if (!objectId || evalRes?.result?.subtype === 'null' || evalRes?.result?.type === 'undefined') {
    throw codedError(
      ERROR_CODES.ELEMENT_NOT_FOUND,
      `No file input element matched "${selector}".`,
      { tabId, selector }
    );
  }

  try {
    const described = await rawCdpSend(tabId, 'DOM.describeNode', { objectId });
    const backendNodeId = described?.node?.backendNodeId;
    if (typeof backendNodeId !== 'number') {
      throw codedError(
        ERROR_CODES.EXECUTION_ERROR,
        `Could not resolve CDP backendNodeId for file input "${selector}".`,
        { tabId, selector }
      );
    }

    await rawCdpSend(tabId, 'DOM.setFileInputFiles', {
      files,
      backendNodeId,
    });
  } finally {
    await rawCdpSend(tabId, 'Runtime.releaseObject', { objectId }).catch(() => {});
  }

  return {
    tabId,
    fileCount: files.length,
    files,
  };
}

/**
 * Accept or dismiss a native JavaScript dialog (`alert`, `confirm`, `prompt`, `beforeunload`).
 */
export async function cdpHandleDialog(tabId, { accept, promptText }) {
  const session = await ensureAttached(tabId, { awaitDomains: true });
  resetIdleTimer(tabId);

  const priorDialog = session.pendingDialog;
  const cmdParams = { accept: Boolean(accept) };
  if (promptText !== undefined) {
    cmdParams.promptText = String(promptText);
  }

  await rawCdpSend(tabId, 'Page.handleJavaScriptDialog', cmdParams);

  if (session.pendingDialog !== null) {
    session.pendingDialog = null;
    cdpEventHooks.onDialogChange?.(tabId, null);
  }

  return {
    tabId,
    handled: true,
    accept: Boolean(accept),
    ...(priorDialog
      ? {
          dialog: {
            type: priorDialog.type,
            message: priorDialog.message,
            url: priorDialog.url,
            ...(priorDialog.defaultPrompt ? { defaultPrompt: priorDialog.defaultPrompt } : {}),
          },
        }
      : {}),
  };
}

/**
 * Emulate viewport size, DPR, mobile mode, user-agent, or color scheme via CDP `Emulation.*`.
 */
export async function cdpEmulate(tabId, params = {}) {
  await ensureAttached(tabId);
  resetIdleTimer(tabId);

  if (params.preset === 'reset') {
    await Promise.all([
      rawCdpSend(tabId, 'Emulation.clearDeviceMetricsOverride'),
      rawCdpSend(tabId, 'Emulation.setUserAgentOverride', { userAgent: '' }),
      rawCdpSend(tabId, 'Emulation.setEmulatedMedia', { features: [] }),
    ]);
    return {
      tabId,
      reset: true,
    };
  }

  const presetDef = params.preset && EMULATION_PRESETS[params.preset] ? EMULATION_PRESETS[params.preset] : null;
  const width = typeof params.width === 'number' ? params.width : presetDef?.width;
  const height = typeof params.height === 'number' ? params.height : presetDef?.height;
  const deviceScaleFactor =
    typeof params.deviceScaleFactor === 'number'
      ? params.deviceScaleFactor
      : presetDef?.deviceScaleFactor;
  const mobile =
    typeof params.mobile === 'boolean' ? params.mobile : presetDef?.mobile;

  const cmds = [];
  if (typeof width === 'number' && typeof height === 'number') {
    cmds.push(
      rawCdpSend(tabId, 'Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: deviceScaleFactor ?? 1,
        mobile: Boolean(mobile),
      })
    );
  }

  if (typeof params.userAgent === 'string') {
    cmds.push(
      rawCdpSend(tabId, 'Emulation.setUserAgentOverride', {
        userAgent: params.userAgent,
      })
    );
  }

  if (typeof params.colorScheme === 'string') {
    const features =
      params.colorScheme === 'no-preference'
        ? []
        : [{ name: 'prefers-color-scheme', value: params.colorScheme }];
    cmds.push(rawCdpSend(tabId, 'Emulation.setEmulatedMedia', { features }));
  }

  await Promise.all(cmds);

  return {
    tabId,
    ...(typeof width === 'number' ? { width } : {}),
    ...(typeof height === 'number' ? { height } : {}),
    ...(typeof deviceScaleFactor === 'number' ? { deviceScaleFactor } : {}),
    ...(typeof mobile === 'boolean' ? { mobile } : {}),
    ...(typeof params.userAgent === 'string' ? { userAgent: params.userAgent } : {}),
    ...(typeof params.colorScheme === 'string' ? { colorScheme: params.colorScheme } : {}),
  };
}

/**
 * Capture screenshot via CDP `Page.captureScreenshot`.
 * Defaults to JPEG (quality 75) for compact fast transfers; honors explicit `format: 'png'`.
 */
export async function cdpCaptureScreenshot(
  tabId,
  {
    format = DEFAULT_SCREENSHOT_FORMAT,
    quality = DEFAULT_SCREENSHOT_QUALITY,
    fullPage = false,
    clip,
  } = {}
) {
  await ensureAttached(tabId);
  resetIdleTimer(tabId);

  const normalizedFormat = format === 'png' ? 'png' : 'jpeg';
  const captureParams = {
    format: normalizedFormat,
    ...(normalizedFormat === 'jpeg' ? { quality } : {}),
  };

  let width = 0;
  let height = 0;
  let devicePixelRatio = 1;
  let res;

  if (clip) {
    captureParams.clip = {
      x: clip.x,
      y: clip.y,
      width: clip.width,
      height: clip.height,
      scale: 1,
    };
    width = Math.round(clip.width);
    height = Math.round(clip.height);

    const [shot, dprEval] = await Promise.all([
      rawCdpSend(tabId, 'Page.captureScreenshot', captureParams),
      rawCdpSend(tabId, 'Runtime.evaluate', {
        expression: 'window.devicePixelRatio || 1',
        returnByValue: true,
      }).catch(() => null),
    ]);
    res = shot;
    if (dprEval?.result?.value) {
      devicePixelRatio = Number(dprEval.result.value) || 1;
    }
  } else if (fullPage) {
    const [metrics, dprEval] = await Promise.all([
      rawCdpSend(tabId, 'Page.getLayoutMetrics').catch(() => null),
      rawCdpSend(tabId, 'Runtime.evaluate', {
        expression: '({ w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio || 1 })',
        returnByValue: true,
      }).catch(() => null),
    ]);
    const viewport = metrics?.cssVisualViewport || metrics?.layoutViewport || {};
    const contentSize = metrics?.cssContentSize || metrics?.contentSize || {};
    width = Math.round(contentSize.width || viewport.clientWidth || dprEval?.result?.value?.w || 1280);
    height = Math.round(contentSize.height || viewport.clientHeight || dprEval?.result?.value?.h || 800);
    devicePixelRatio = Number(dprEval?.result?.value?.dpr) || 1;

    const clampedW = Math.min(Math.max(width, 1), MAX_FULLPAGE_DIMENSION);
    const clampedH = Math.min(Math.max(height, 1), MAX_FULLPAGE_DIMENSION);
    captureParams.captureBeyondViewport = true;
    captureParams.clip = {
      x: 0,
      y: 0,
      width: clampedW,
      height: clampedH,
      scale: 1,
    };
    width = clampedW;
    height = clampedH;

    res = await rawCdpSend(tabId, 'Page.captureScreenshot', captureParams);
  } else {
    const [shot, dprEval] = await Promise.all([
      rawCdpSend(tabId, 'Page.captureScreenshot', captureParams),
      rawCdpSend(tabId, 'Runtime.evaluate', {
        expression: '({ w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio || 1 })',
        returnByValue: true,
      }).catch(() => null),
    ]);
    res = shot;
    if (dprEval?.result?.value) {
      width = Math.round(dprEval.result.value.w || 0);
      height = Math.round(dprEval.result.value.h || 0);
      devicePixelRatio = Number(dprEval.result.value.dpr) || 1;
    }
  }

  if (!res?.data) {
    throw codedError(ERROR_CODES.EXECUTION_ERROR, 'CDP Page.captureScreenshot returned empty image data.');
  }

  return {
    base64: res.data,
    mimeType: normalizedFormat === 'jpeg' ? 'image/jpeg' : 'image/png',
    width,
    height,
    devicePixelRatio,
    fullPage: Boolean(fullPage),
    method: 'cdp',
  };
}

function isSyntaxErrorException(exceptionDetails) {
  if (!exceptionDetails) return false;
  const className = exceptionDetails.exception?.className || '';
  const desc = exceptionDetails.exception?.description || exceptionDetails.text || '';
  return className === 'SyntaxError' || /SyntaxError/i.test(desc);
}

function formatEvaluateResult(remoteObj) {
  if (!remoteObj || typeof remoteObj !== 'object') {
    return { result: null, type: 'undefined', description: 'undefined' };
  }

  if (remoteObj.type === 'undefined') {
    return { result: null, type: 'undefined', description: 'undefined' };
  }

  if (remoteObj.subtype === 'null') {
    return { result: null, type: 'null' };
  }

  if ('value' in remoteObj) {
    const val = remoteObj.value;
    const type = Array.isArray(val) ? 'array' : val === null ? 'null' : typeof val;
    return { result: val, type };
  }

  const type = remoteObj.subtype || remoteObj.type || 'object';
  const description =
    remoteObj.description || remoteObj.unserializableValue || remoteObj.className || type;
  return { result: null, type, description };
}

/**
 * Evaluate JavaScript in the page MAIN world via CDP `Runtime.evaluate`.
 */
export async function cdpEvaluate(tabId, { code, awaitPromise = true, timeoutMs = 10_000 }) {
  await ensureAttached(tabId, { domains: ['Runtime'], awaitDomains: true });
  resetIdleTimer(tabId);

  const runEval = async (expression, returnByValue = true) => {
    const evalPromise = rawCdpSend(tabId, 'Runtime.evaluate', {
      expression,
      awaitPromise: Boolean(awaitPromise),
      returnByValue,
      userGesture: true,
      timeout: timeoutMs,
    });

    let timer = null;
    try {
      return await Promise.race([
        evalPromise,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(
              codedError(
                ERROR_CODES.TIMEOUT,
                `JavaScript evaluation timed out after ${timeoutMs}ms.`,
                { tabId, timeoutMs }
              )
            );
          }, timeoutMs + 500);
        }),
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  };

  const evaluateWithSerializationFallback = async (expression) => {
    try {
      return await runEval(expression, true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/serialize|circular|reference chain|object could not be cloned/i.test(msg)) {
        return await runEval(expression, false);
      }
      throw err;
    }
  };

  let res = await evaluateWithSerializationFallback(code);

  if (res?.exceptionDetails && isSyntaxErrorException(res.exceptionDetails)) {
    const hasReturnKeyword = /\breturn\b/.test(code);
    if (!hasReturnKeyword) {
      const exprAttempt = await evaluateWithSerializationFallback(
        `(async () => {\nreturn (\n${code}\n);\n})()`
      );
      if (!exprAttempt?.exceptionDetails || !isSyntaxErrorException(exprAttempt.exceptionDetails)) {
        res = exprAttempt;
      } else {
        res = await evaluateWithSerializationFallback(`(async () => {\n${code}\n})()`);
      }
    } else {
      res = await evaluateWithSerializationFallback(`(async () => {\n${code}\n})()`);
    }
  }

  if (res?.exceptionDetails) {
    const details = res.exceptionDetails;
    const errMsg =
      details.exception?.description ||
      details.exception?.value ||
      details.text ||
      'JavaScript execution threw an exception.';
    throw codedError(ERROR_CODES.SCRIPT_ERROR, String(errMsg), {
      line: details.lineNumber !== undefined ? details.lineNumber + 1 : undefined,
      column: details.columnNumber !== undefined ? details.columnNumber + 1 : undefined,
    });
  }

  const formatted = formatEvaluateResult(res?.result);
  return {
    tabId,
    ...formatted,
    method: 'cdp',
  };
}

/**
 * Read buffered console entries for `tabId` (`chrome_read_console`).
 */
export async function readConsole(
  tabId,
  { level = 'all', onlyErrors = false, pattern, limit = 50, clear = false } = {}
) {
  let session = tabSessions.get(tabId);
  try {
    session = await ensureAttached(tabId, { domains: ['Runtime'], awaitDomains: true });
  } catch (err) {
    if (!session || session.consoleBuffer.length === 0) {
      throw err;
    }
  }

  const totalBuffered = session.consoleBuffer.length;
  let matcher = null;
  if (typeof pattern === 'string' && pattern.length > 0) {
    try {
      const re = new RegExp(pattern, 'i');
      matcher = (text) => re.test(text);
    } catch {
      const lower = pattern.toLowerCase();
      matcher = (text) => text.toLowerCase().includes(lower);
    }
  }

  const filtered = session.consoleBuffer.filter((entry) => {
    if (onlyErrors && entry.level !== 'error') return false;
    if (!onlyErrors && level && level !== 'all' && entry.level !== level) return false;
    if (matcher && !matcher(String(entry.text || ''))) return false;
    return true;
  });

  const entries = filtered.slice(-limit);
  if (clear === true) {
    session.consoleBuffer.length = 0;
  }

  return {
    tabId,
    debuggerAttached: session.attached,
    totalBuffered,
    count: entries.length,
    entries,
  };
}

/**
 * Read buffered network entries for `tabId` (`chrome_read_network`).
 * When `includeBody: true`, retrieves text-like response bodies via CDP `Network.getResponseBody`,
 * skipping binary payloads (`bodySkipped: 'binary'`), capping to `maxBodyChars`, and handling
 * evicted buffers gracefully (`bodySkipped: 'unavailable'`).
 */
export async function readNetwork(
  tabId,
  {
    urlPattern,
    method,
    statusMin,
    statusMax,
    failedOnly = false,
    limit = 50,
    clear = false,
    includeBody = false,
    maxBodyChars = DEFAULT_MAX_BODY_CHARS,
  } = {}
) {
  let session = tabSessions.get(tabId);
  try {
    session = await ensureAttached(tabId, { domains: ['Network'], awaitDomains: true });
  } catch (err) {
    if (!session || session.networkBuffer.length === 0) {
      throw err;
    }
  }

  const totalBuffered = session.networkBuffer.length;
  const lowerUrlPattern = typeof urlPattern === 'string' && urlPattern ? urlPattern.toLowerCase() : '';
  const upperMethod = typeof method === 'string' && method ? method.toUpperCase() : '';

  const filtered = session.networkBuffer.filter((entry) => {
    if (lowerUrlPattern && !String(entry.url || '').toLowerCase().includes(lowerUrlPattern)) {
      return false;
    }
    if (upperMethod && String(entry.method || '').toUpperCase() !== upperMethod) {
      return false;
    }
    if (typeof statusMin === 'number') {
      if (typeof entry.status !== 'number' || entry.status < statusMin) return false;
    }
    if (typeof statusMax === 'number') {
      if (typeof entry.status !== 'number' || entry.status > statusMax) return false;
    }
    if (failedOnly) {
      const isFailed = entry.failed === true || (typeof entry.status === 'number' && entry.status >= 400);
      if (!isFailed) return false;
    }
    return true;
  });

  const entries = filtered.slice(-limit).map(({ _startTimestamp, ...clean }) => ({ ...clean }));

  if (includeBody === true) {
    const cap = Math.max(64, Math.min(65536, Math.round(Number(maxBodyChars) || DEFAULT_MAX_BODY_CHARS)));
    await Promise.all(
      entries.map(async (entry) => {
        if (!session.attached) {
          entry.bodySkipped = 'unavailable';
          return;
        }
        if (!entry.mimeType || !isTextLikeMimeType(entry.mimeType)) {
          if (entry.status === undefined && entry.failed) {
            entry.bodySkipped = 'unavailable';
          } else {
            entry.bodySkipped = 'binary';
          }
          return;
        }
        try {
          const bodyRes = await rawCdpSend(tabId, 'Network.getResponseBody', {
            requestId: entry.requestId,
          });
          if (bodyRes?.base64Encoded === true) {
            entry.bodySkipped = 'binary';
            return;
          }
          if (typeof bodyRes?.body === 'string') {
            if (bodyRes.body.length > cap) {
              entry.body = bodyRes.body.slice(0, cap);
              entry.bodyTruncated = true;
            } else {
              entry.body = bodyRes.body;
              entry.bodyTruncated = false;
            }
          } else {
            entry.bodySkipped = 'unavailable';
          }
        } catch {
          entry.bodySkipped = 'unavailable';
        }
      })
    );
  }

  if (clear === true) {
    session.networkBuffer.length = 0;
    session.networkByRequestId.clear();
  }

  return {
    tabId,
    debuggerAttached: session.attached,
    totalBuffered,
    count: entries.length,
    entries,
  };
}
