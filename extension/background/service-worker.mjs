/**
 * Antigravity Chrome — MV3 Service Worker Main Router
 *
 * Orchestrates:
 * - Bridge WebSocket lifecycle + `chrome.alarms` keepalive watchdog
 * - Extension action badge status (`ON`, `II`, `!`, empty)
 * - Dispatch for all 29 `chrome_*` actions (including `chrome_batch`, Shadow DOM/iframes,
 *   Set-of-Mark/cropped screenshots, uploads/downloads, drag, dialogs, emulation,
 *   network response bodies, session replay, history & bookmarks)
 * - 4-stage safety gate, debounced action log, and top-frame Shadow DOM overlay lifecycle
 * - Long-lived `'ui'` ports (`UI_STATE_PUSH`) and `chrome.runtime.onMessage` (`UI_*` & `CS_*`)
 */

import {
  DEFAULT_ACTION_TIMEOUT_MS,
  ERROR_CODES,
  EXTENSION_EVENTS,
  EXT_MSG_TYPES,
  TOOLS_BY_NAME,
  TOOL_NAMES,
  WS_MSG_TYPES,
  extractHostname,
  findBlockedDomainMatch,
  makeError,
  makeMessage,
  validateToolArgs,
} from '../shared/protocol.mjs';
import { BridgeWsClient } from './ws-client.mjs';
import { SafetyManager } from './safety.mjs';
import {
  closeTabs,
  createTab,
  findAcrossFrames,
  focusTab,
  getActiveTabSummary,
  getCachedControlledGroupId,
  invalidateActiveTabCache,
  listTabs,
  navigateTab,
  parseFrameRef,
  queryAntigravityGroups,
  readPageAcrossFrames,
  resolveRefInTab,
  resolveTargetTab,
  sendToContentScript,
  trySendToContentScript,
  waitForTabDomReady,
} from './tabs.mjs';
import {
  cdpClearFocused,
  cdpClick,
  cdpDrag,
  cdpEmulate,
  cdpEvaluate,
  cdpHandleDialog,
  cdpHover,
  cdpKey,
  cdpScroll,
  cdpSetFileInputFiles,
  cdpType,
  detachAll,
  detachTab,
  getPendingDialog,
  initCdpListeners,
  isDebuggerAttached,
  readConsole,
  readNetwork,
  setCdpEventHooks,
} from './cdp.mjs';
import {
  handleDownloads,
  searchBookmarks,
  searchHistory,
} from './browser-data.mjs';
import { ReplayRecorder } from './replay.mjs';
import {
  captureTabScreenshot,
  getViewportMetricsFast,
} from './screenshot.mjs';

const KEEPALIVE_ALARM_NAME = 'antigravity-keepalive';
const KEEPALIVE_PERIOD_MINUTES = 0.5;
const UI_BROADCAST_COALESCE_MS = 40;

/** @type {Set<chrome.runtime.Port>} */
const uiPorts = new Set();

/** @type {Map<string, AbortController>} */
const inFlightRequests = new Map();

/** @type {Set<number>} */
const activeOverlayTabs = new Set();

let cachedActiveTab = null;
let uiBroadcastPending = false;
let uiBroadcastTimer = null;
let lastUiBroadcastAt = 0;
let activeTabRefreshTimer = null;
let lastBadgeText = null;
let lastBadgeColor = null;

initCdpListeners();

const replay = new ReplayRecorder({
  onChange: () => {
    scheduleUiBroadcast();
  },
});

setCdpEventHooks({
  onDialogChange: () => {
    sendBridgeStateUpdate();
    scheduleUiBroadcast();
  },
});

const safety = new SafetyManager({
  onStateChange: () => {
    void updateBadge();
    sendBridgeStateUpdate();
    scheduleUiBroadcast();
  },
  onActionLogChange: () => {
    scheduleUiBroadcast();
  },
  onConfirmationRequested: (info) => {
    wsClient.send(
      makeMessage(WS_MSG_TYPES.EVENT, {
        event: EXTENSION_EVENTS.CONFIRMATION_REQUESTED,
        payload: {
          requestId: info.requestId,
          action: info.action,
          summary: info.summary,
          domain: info.domain,
          expiresAt: info.expiresAt,
        },
      })
    );

    if (safety.settings.showOverlay && typeof info.tabId === 'number') {
      activeOverlayTabs.add(info.tabId);
      void trySendToContentScript(
        info.tabId,
        {
          type: EXT_MSG_TYPES.CS_CONFIRM_PROMPT,
          requestId: info.requestId,
          action: info.action,
          summary: info.summary,
          domain: info.domain,
          timeoutMs: Math.max(1_000, info.expiresAt - Date.now()),
        },
        { autoInject: true, frameId: 0 }
      );
    }
    scheduleUiBroadcast();
  },
  onConfirmationResolved: ({ requestId, approved, tabId }) => {
    wsClient.send(
      makeMessage(WS_MSG_TYPES.EVENT, {
        event: EXTENSION_EVENTS.CONFIRMATION_RESOLVED,
        payload: {
          requestId,
          approved,
        },
      })
    );

    if (typeof tabId === 'number') {
      void trySendToContentScript(
        tabId,
        {
          type: EXT_MSG_TYPES.CS_CONFIRM_DISMISS,
          requestId,
        },
        { frameId: 0 }
      );
    }
    scheduleUiBroadcast();
  },
  onHandoffRequested: (info) => {
    wsClient.send(
      makeMessage(WS_MSG_TYPES.EVENT, {
        event: EXTENSION_EVENTS.HANDOFF_REQUESTED,
        payload: {
          requestId: info.requestId,
          tabId: info.tabId,
          reason: info.reason,
          message: info.message,
          domain: info.domain,
          expiresAt: info.expiresAt,
        },
      })
    );

    if (typeof info.tabId === 'number') {
      activeOverlayTabs.add(info.tabId);
      void trySendToContentScript(
        info.tabId,
        {
          type: EXT_MSG_TYPES.CS_HANDOFF_PROMPT,
          requestId: info.requestId,
          reason: info.reason,
          message: info.message,
          domain: info.domain,
          timeoutMs: Math.max(1_000, info.expiresAt - Date.now()),
        },
        { autoInject: true, frameId: 0 }
      );
    }
    scheduleUiBroadcast();
  },
  onHandoffResolved: ({ requestId, resumed, tabId, reason }) => {
    wsClient.send(
      makeMessage(WS_MSG_TYPES.EVENT, {
        event: EXTENSION_EVENTS.HANDOFF_RESOLVED,
        payload: {
          requestId,
          resumed,
          reason,
        },
      })
    );

    if (typeof tabId === 'number') {
      void trySendToContentScript(
        tabId,
        {
          type: EXT_MSG_TYPES.CS_HANDOFF_DISMISS,
          requestId,
        },
        { frameId: 0 }
      );
    }
    scheduleUiBroadcast();
  },
});

const wsClient = new BridgeWsClient({
  getHelloPayload: () => ({
    paused: safety.paused,
    settings: safety.getBridgeSettingsSummary(),
  }),
  onMessage: (msg) => {
    void handleBridgeMessage(msg);
  },
  onStateChange: () => {
    void updateBadge();
    scheduleUiBroadcast();
  },
  onConnected: () => {
    void refreshActiveTabCache().then(() => {
      sendBridgeStateUpdate();
      scheduleUiBroadcast();
    });
  },
  onDisconnected: () => {
    scheduleUiBroadcast();
  },
});

function ensureKeepaliveAlarm() {
  try {
    chrome.alarms.create(KEEPALIVE_ALARM_NAME, {
      periodInMinutes: KEEPALIVE_PERIOD_MINUTES,
    });
  } catch {
    // Ignore if alarms API unavailable
  }
}

async function boot() {
  ensureKeepaliveAlarm();
  await safety.init();
  await Promise.all([refreshActiveTabCache(), queryAntigravityGroups()]);
  await updateBadge();
  await wsClient.connect();
  scheduleUiBroadcast();
}

async function refreshActiveTabCache() {
  cachedActiveTab = await getActiveTabSummary();
  return cachedActiveTab;
}

function buildUiStateSnapshot() {
  const conn = wsClient.getConnectionState();
  return {
    connectionStatus: conn.connectionStatus,
    paused: safety.paused,
    settings: safety.settings,
    blockedDomains: safety.blockedDomains,
    trustedDomains: safety.trustedDomains,
    pendingConfirmations: safety.getPendingConfirmations(),
    pendingHandoffs: safety.getPendingHandoffs(),
    lentTabIds: safety.lentTabIds,
    actionLog: safety.actionLog,
    configSource: conn.configSource,
    host: conn.host,
    useTls: conn.useTls,
    isTailscale: conn.isTailscale,
    port: conn.port,
    hasToken: conn.hasToken,
    tokenPreview: conn.tokenPreview,
    lastError: conn.lastError,
    activeTab: cachedActiveTab,
    controlledGroupId: getCachedControlledGroupId(),
    replay: replay.status(),
    pendingDialog: getPendingDialog(),
  };
}

function flushUiBroadcast() {
  uiBroadcastPending = false;
  if (uiBroadcastTimer !== null) {
    clearTimeout(uiBroadcastTimer);
    uiBroadcastTimer = null;
  }
  if (uiPorts.size === 0) return;
  lastUiBroadcastAt = Date.now();
  const snapshot = buildUiStateSnapshot();
  const message = {
    type: EXT_MSG_TYPES.UI_STATE_PUSH,
    ...snapshot,
    state: snapshot,
  };
  for (const port of [...uiPorts]) {
    try {
      port.postMessage(message);
    } catch {
      uiPorts.delete(port);
    }
  }
}

function scheduleUiBroadcast() {
  if (uiPorts.size === 0 || uiBroadcastPending) return;
  const elapsed = Date.now() - lastUiBroadcastAt;
  if (elapsed >= UI_BROADCAST_COALESCE_MS) {
    uiBroadcastPending = true;
    queueMicrotask(flushUiBroadcast);
    return;
  }
  if (uiBroadcastTimer === null) {
    uiBroadcastTimer = setTimeout(flushUiBroadcast, UI_BROADCAST_COALESCE_MS - elapsed);
  }
}

function sendBridgeStateUpdate() {
  wsClient.send(
    makeMessage(WS_MSG_TYPES.EVENT, {
      event: EXTENSION_EVENTS.STATE_UPDATE,
      payload: {
        paused: safety.paused,
        controlledGroupId: getCachedControlledGroupId(),
        activeTab: cachedActiveTab,
        pendingDialog: getPendingDialog(),
        settings: safety.getBridgeSettingsSummary(),
      },
    })
  );
}

async function updateBadge() {
  if (!chrome.action) return;
  const conn = wsClient.getConnectionState();

  let text = '';
  let color = '#64748B';

  if (safety.paused) {
    text = 'II';
    color = '#F59E0B';
  } else if (conn.connectionStatus === 'auth_error') {
    text = '!';
    color = '#EF4444';
  } else if (conn.connectionStatus === 'connected') {
    text = 'ON';
    color = '#10B981';
  }

  if (text === lastBadgeText && color === lastBadgeColor) {
    return;
  }
  lastBadgeText = text;
  lastBadgeColor = color;

  try {
    await Promise.all([
      chrome.action.setBadgeText({ text }),
      chrome.action.setBadgeBackgroundColor({ color }),
      typeof chrome.action.setBadgeTextColor === 'function'
        ? chrome.action.setBadgeTextColor({ color: '#FFFFFF' })
        : Promise.resolve(),
    ]);
  } catch {
    // Ignore badge API errors
  }
}

function abortAllInFlight(reason = 'paused') {
  for (const [id, controller] of inFlightRequests.entries()) {
    try {
      controller.abort(reason);
    } catch {
      // Ignore
    }
    inFlightRequests.delete(id);
  }
}

async function hideAllOverlays() {
  const tabsToNotify = new Set(activeOverlayTabs);
  if (cachedActiveTab?.tabId !== undefined) {
    tabsToNotify.add(cachedActiveTab.tabId);
  }
  activeOverlayTabs.clear();
  await Promise.all(
    [...tabsToNotify].map((tabId) =>
      trySendToContentScript(
        tabId,
        {
          type: EXT_MSG_TYPES.CS_OVERLAY_UPDATE,
          visible: false,
          active: false,
          paused: safety.paused,
          actionLabel: '',
        },
        { frameId: 0 }
      )
    )
  );
}

async function updateOverlaysPaused(paused) {
  const tabsToNotify = new Set(activeOverlayTabs);
  if (cachedActiveTab?.tabId !== undefined) {
    tabsToNotify.add(cachedActiveTab.tabId);
  }
  await Promise.all(
    [...tabsToNotify].map((tabId) =>
      trySendToContentScript(
        tabId,
        {
          type: EXT_MSG_TYPES.CS_OVERLAY_UPDATE,
          visible: safety.settings.showOverlay && tabsToNotify.has(tabId),
          active: false,
          paused,
          actionLabel: paused ? 'Paused by user' : 'Resumed',
        },
        { frameId: 0 }
      )
    )
  );
}

async function setPausedState(paused) {
  await safety.init();
  const next = Boolean(paused);
  await safety.setPaused(next);
  if (next) {
    abortAllInFlight('paused');
    await detachAll();
    await updateOverlaysPaused(true);
  } else {
    await updateOverlaysPaused(false);
  }
  await updateBadge();
  sendBridgeStateUpdate();
  scheduleUiBroadcast();
}

async function triggerEmergencyStop() {
  await safety.init();
  await safety.setPaused(true);
  safety.cancelAllConfirmations('paused');
  abortAllInFlight('emergency_stop');
  await detachAll();
  await hideAllOverlays();
  await updateBadge();
  sendBridgeStateUpdate();
  scheduleUiBroadcast();
}

function normalizeError(err) {
  if (err && typeof err === 'object' && typeof err.code === 'string') {
    return makeError(err.code, err.message || 'Action failed', err.details);
  }
  const msg = err instanceof Error ? err.message : String(err || 'Unexpected error');
  return makeError(ERROR_CODES.EXECUTION_ERROR, msg);
}

function buildActionSummary(action, params = {}, domain = '') {
  const suffix = domain ? ` on ${domain}` : '';
  switch (action) {
    case TOOL_NAMES.STATUS:
      return 'Check connection status';
    case TOOL_NAMES.TABS_LIST:
      return params.onlyGroup ? 'List Antigravity tabs' : 'List open tabs';
    case TOOL_NAMES.TABS_CREATE:
      return `Open new tab${params.url ? `: ${extractHostname(params.url) || params.url}` : ''}`;
    case TOOL_NAMES.TABS_CLOSE:
      return 'Close tab(s)';
    case TOOL_NAMES.TABS_FOCUS:
      return `Focus tab #${params.tabId}`;
    case TOOL_NAMES.NAVIGATE: {
      const navAction = params.action ?? (params.url ? 'url' : 'reload');
      if (navAction === 'url' && params.url) {
        return `Navigate to ${extractHostname(params.url) || params.url}`;
      }
      return `Navigate ${navAction}${suffix}`;
    }
    case TOOL_NAMES.READ_PAGE:
      return `Read page (${params.filter || 'interactive'})${suffix}`;
    case TOOL_NAMES.GET_PAGE_TEXT:
      return `Extract page text${suffix}`;
    case TOOL_NAMES.FIND:
      return `Find "${params.query || params.selector || params.role || ''}"${suffix}`;
    case TOOL_NAMES.SCREENSHOT: {
      const tag = params.annotate ? 'annotated ' : params.ref ? `cropped (${params.ref}) ` : params.fullPage ? 'full-page ' : '';
      return `Capture ${tag}screenshot${suffix}`;
    }
    case TOOL_NAMES.CLICK:
      return `Click ${params.ref || `(${params.x}, ${params.y})`}${suffix}`;
    case TOOL_NAMES.HOVER:
      return `Hover ${params.ref || `(${params.x}, ${params.y})`}${suffix}`;
    case TOOL_NAMES.TYPE:
      return `Type ${String(params.text || '').length} char(s)${params.submit ? ' + Enter' : ''}${suffix}`;
    case TOOL_NAMES.KEY:
      return `Press ${[...(params.modifiers || []), params.key].join('+')}${suffix}`;
    case TOOL_NAMES.SCROLL:
      return `Scroll ${params.to || params.direction || (params.intoView ? 'into view' : 'page')}${suffix}`;
    case TOOL_NAMES.FORM_INPUT:
      return `Set form input ${params.ref}${suffix}`;
    case TOOL_NAMES.WAIT:
      return `Wait (${params.selector || params.text || params.textGone || params.urlIncludes || `${params.ms}ms`})${suffix}`;
    case TOOL_NAMES.JAVASCRIPT:
      return `Run JavaScript${suffix}`;
    case TOOL_NAMES.READ_CONSOLE:
      return `Read console logs${suffix}`;
    case TOOL_NAMES.READ_NETWORK:
      return `Read network logs${params.includeBody ? ' (+bodies)' : ''}${suffix}`;
    case TOOL_NAMES.BATCH: {
      const count = Array.isArray(params.steps) ? params.steps.length : 0;
      return `Batch (${count} step${count === 1 ? '' : 's'})${suffix}`;
    }
    case TOOL_NAMES.UPLOAD_FILE: {
      const count = Array.isArray(params.files) ? params.files.length : 0;
      return `Upload ${count} file${count === 1 ? '' : 's'} to ${params.ref || params.selector || 'input'}${suffix}`;
    }
    case TOOL_NAMES.DOWNLOADS:
      return params.action === 'wait'
        ? `Wait for download${params.query ? ` "${params.query}"` : ''}`
        : `List downloads${params.query ? ` ("${params.query}")` : ''}`;
    case TOOL_NAMES.DRAG: {
      const from = params.fromRef || `(${params.fromX}, ${params.fromY})`;
      const to = params.toRef || `(${params.toX}, ${params.toY})`;
      return `Drag ${from} → ${to}${suffix}`;
    }
    case TOOL_NAMES.HANDLE_DIALOG:
      return `${params.accept ? 'Accept' : 'Dismiss'} browser dialog${suffix}`;
    case TOOL_NAMES.EMULATE:
      return params.preset === 'reset'
        ? `Reset viewport emulation${suffix}`
        : `Emulate ${params.preset || `${params.width || '?'}x${params.height || '?'}`}${params.colorScheme ? ` (${params.colorScheme})` : ''}${suffix}`;
    case TOOL_NAMES.SESSION_REPLAY:
      return `Session replay: ${params.action || 'status'}`;
    case TOOL_NAMES.HISTORY_SEARCH:
      return `Search history${params.query ? ` "${params.query}"` : ''}`;
    case TOOL_NAMES.BOOKMARKS_SEARCH:
      return `Search bookmarks "${params.query || ''}"`;
    default:
      return `${action}${suffix}`;
  }
}

function buildOverlayLabel(action, params = {}, targetInfo = null) {
  switch (action) {
    case TOOL_NAMES.NAVIGATE:
      return params.url ? `Navigating to ${extractHostname(params.url) || params.url}...` : 'Navigating...';
    case TOOL_NAMES.READ_PAGE:
      return 'Reading page structure...';
    case TOOL_NAMES.GET_PAGE_TEXT:
      return 'Reading page text...';
    case TOOL_NAMES.FIND:
      return `Finding "${String(params.query || params.selector || params.role || '').slice(0, 28)}"...`;
    case TOOL_NAMES.SCREENSHOT:
      return 'Capturing screenshot...';
    case TOOL_NAMES.CLICK:
      return targetInfo?.name ? `Clicking "${targetInfo.name.slice(0, 28)}"...` : 'Clicking element...';
    case TOOL_NAMES.HOVER:
      return targetInfo?.name ? `Hovering "${targetInfo.name.slice(0, 28)}"...` : 'Hovering element...';
    case TOOL_NAMES.TYPE:
      return 'Typing text...';
    case TOOL_NAMES.KEY:
      return `Pressing ${params.key}...`;
    case TOOL_NAMES.SCROLL:
      return 'Scrolling page...';
    case TOOL_NAMES.FORM_INPUT:
      return 'Updating form field...';
    case TOOL_NAMES.WAIT:
      return 'Waiting for page condition...';
    case TOOL_NAMES.JAVASCRIPT:
      return 'Running JavaScript...';
    case TOOL_NAMES.READ_CONSOLE:
      return 'Reading console logs...';
    case TOOL_NAMES.READ_NETWORK:
      return 'Reading network logs...';
    case TOOL_NAMES.BATCH: {
      const count = Array.isArray(params.steps) ? params.steps.length : 0;
      return `Running batch (${count} step${count === 1 ? '' : 's'})...`;
    }
    case TOOL_NAMES.UPLOAD_FILE:
      return 'Uploading file(s)...';
    case TOOL_NAMES.DRAG:
      return 'Dragging element...';
    case TOOL_NAMES.HANDLE_DIALOG:
      return params.accept ? 'Accepting dialog...' : 'Dismissing dialog...';
    case TOOL_NAMES.EMULATE:
      return params.preset === 'reset' ? 'Resetting viewport...' : `Emulating ${params.preset || 'viewport'}...`;
    default:
      return 'Working...';
  }
}

function markOverlayActive(tabId, actionLabel) {
  if (!safety.settings.showOverlay || safety.paused || typeof tabId !== 'number') return;
  activeOverlayTabs.add(tabId);
  void trySendToContentScript(
    tabId,
    {
      type: EXT_MSG_TYPES.CS_OVERLAY_UPDATE,
      visible: true,
      active: true,
      paused: false,
      actionLabel,
    },
    { autoInject: true, frameId: 0 }
  );
}

function markOverlayIdle(tabId) {
  if (!safety.settings.showOverlay || typeof tabId !== 'number') return;
  if (!activeOverlayTabs.has(tabId)) return;
  void trySendToContentScript(
    tabId,
    {
      type: EXT_MSG_TYPES.CS_OVERLAY_UPDATE,
      visible: true,
      active: false,
      paused: safety.paused,
      actionLabel: safety.paused ? 'Paused by user' : 'Ready',
    },
    { frameId: 0 }
  );
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    const err = new Error('Action aborted.');
    err.code = safety.paused ? ERROR_CODES.PAUSED_BY_USER : ERROR_CODES.TIMEOUT;
    throw err;
  }
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeError(safety.paused ? ERROR_CODES.PAUSED_BY_USER : ERROR_CODES.TIMEOUT, 'Wait cancelled.'));
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeError(safety.paused ? ERROR_CODES.PAUSED_BY_USER : ERROR_CODES.TIMEOUT, 'Wait cancelled.'));
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function isSubframeBlocked(url) {
  return Boolean(findBlockedDomainMatch(url, safety.blockedDomains));
}

async function handleJavascriptScriptingFallback(tabId, { code, awaitPromise = true }) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      args: [code, Boolean(awaitPromise)],
      func: async (src, shouldAwait) => {
        const formatVal = (val) => {
          if (val === undefined) return { result: null, type: 'undefined', description: 'undefined' };
          if (val === null) return { result: null, type: 'null' };
          const t = typeof val;
          if (t === 'boolean' || t === 'number' || t === 'string') {
            return { result: val, type: t };
          }
          if (t === 'function' || t === 'symbol' || t === 'bigint') {
            return { result: null, type: t, description: String(val) };
          }
          if (val instanceof Node) {
            return {
              result: null,
              type: 'node',
              description: val.nodeName + (val.id ? `#${val.id}` : ''),
            };
          }
          try {
            const cloned = JSON.parse(JSON.stringify(val));
            return { result: cloned, type: Array.isArray(val) ? 'array' : 'object' };
          } catch {
            return { result: null, type: 'object', description: Object.prototype.toString.call(val) };
          }
        };

        try {
          let fn;
          try {
            fn = new Function(`return (\n${src}\n);`);
          } catch {
            const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
            const hasReturn = /\breturn\b/.test(src);
            if (!hasReturn) {
              try {
                fn = new AsyncFunction(`return (\n${src}\n);`);
              } catch {
                fn = new AsyncFunction(src);
              }
            } else {
              fn = new AsyncFunction(src);
            }
          }
          const raw = fn();
          const finalVal = shouldAwait && raw && typeof raw.then === 'function' ? await raw : raw;
          return { ok: true, ...formatVal(finalVal) };
        } catch (err) {
          return {
            ok: false,
            errorMessage: err instanceof Error ? err.stack || err.message : String(err),
          };
        }
      },
    });

    const outcome = results?.[0]?.result;
    if (!outcome || !outcome.ok) {
      const err = new Error(outcome?.errorMessage || 'Script execution failed in MAIN world fallback.');
      err.code = ERROR_CODES.SCRIPT_ERROR;
      throw err;
    }

    return {
      tabId,
      result: outcome.result,
      type: outcome.type,
      ...(outcome.description !== undefined ? { description: outcome.description } : {}),
      method: 'scripting_fallback',
    };
  } catch (err) {
    if (err?.code) throw err;
    const wrapped = new Error(
      `JavaScript fallback failed (debugger unavailable and scripting failed): ${err instanceof Error ? err.message : String(err)}`
    );
    wrapped.code = ERROR_CODES.SCRIPT_ERROR;
    throw wrapped;
  }
}

async function handleWait(tab, params, signal) {
  const startedAt = Date.now();
  const timeoutMs = params.timeoutMs ?? 10_000;
  const deadline = startedAt + timeoutMs;

  const hasDomCondition = Boolean(params.selector || params.text || params.textGone);
  const hasUrlCondition = Boolean(params.urlIncludes);

  if (typeof params.ms === 'number' && !hasDomCondition && !hasUrlCondition) {
    await sleepAbortable(params.ms, signal);
    const freshTab = await chrome.tabs.get(tab.id).catch(() => tab);
    return {
      tabId: tab.id,
      matched: true,
      condition: `ms:${params.ms}`,
      elapsedMs: Date.now() - startedAt,
      url: freshTab.url || '',
    };
  }

  if (typeof params.ms === 'number') {
    await sleepAbortable(params.ms, signal);
  }

  if (hasUrlCondition) {
    while (true) {
      throwIfAborted(signal);
      const current = await chrome.tabs.get(tab.id);
      if ((current.url || '').includes(params.urlIncludes)) {
        break;
      }
      if (Date.now() >= deadline) {
        const err = new Error(`Timed out after ${timeoutMs}ms waiting for URL to include "${params.urlIncludes}".`);
        err.code = ERROR_CODES.TIMEOUT;
        throw err;
      }
      await sleepAbortable(Math.min(200, Math.max(50, deadline - Date.now())), signal);
    }
  }

  if (hasDomCondition) {
    while (true) {
      throwIfAborted(signal);
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const err = new Error(`Timed out after ${timeoutMs}ms waiting for DOM condition.`);
        err.code = ERROR_CODES.TIMEOUT;
        throw err;
      }

      try {
        const csRes = await sendToContentScript(tab.id, {
          type: EXT_MSG_TYPES.CS_WAIT,
          selector: params.selector,
          text: params.text,
          textGone: params.textGone,
          timeoutMs: remaining,
        });
        if (csRes.ok) {
          const freshTab = await chrome.tabs.get(tab.id).catch(() => tab);
          return {
            tabId: tab.id,
            matched: true,
            condition: csRes.data?.condition || 'dom',
            elapsedMs: Date.now() - startedAt,
            url: freshTab.url || csRes.data?.url || '',
          };
        }
        if (csRes.error?.code === ERROR_CODES.TIMEOUT || csRes.error?.code === ERROR_CODES.INVALID_PARAMS) {
          const err = new Error(csRes.error.message);
          err.code = csRes.error.code;
          throw err;
        }
      } catch (err) {
        if (
          err?.code === ERROR_CODES.TIMEOUT ||
          err?.code === ERROR_CODES.INVALID_PARAMS ||
          err?.code === ERROR_CODES.RESTRICTED_URL
        ) {
          throw err;
        }
        await sleepAbortable(Math.min(250, Math.max(50, deadline - Date.now())), signal);
      }
    }
  }

  const freshTab = await chrome.tabs.get(tab.id).catch(() => tab);
  return {
    tabId: tab.id,
    matched: true,
    condition: `urlIncludes:${params.urlIncludes}`,
    elapsedMs: Date.now() - startedAt,
    url: freshTab.url || '',
  };
}

function dispatchSessionReplay(args = {}) {
  switch (args.action) {
    case 'start':
      return replay.start({
        captureThumbnails: args.captureThumbnails,
        maxFrames: args.maxFrames,
      });
    case 'stop':
      return replay.stop();
    case 'clear':
      return replay.clear();
    case 'export':
      return replay.export({ format: args.format ?? 'html' });
    case 'status':
    default:
      return replay.status();
  }
}

const BATCH_URL_MUTATING_ACTIONS = new Set([
  TOOL_NAMES.CLICK,
  TOOL_NAMES.TYPE,
  TOOL_NAMES.KEY,
  TOOL_NAMES.FORM_INPUT,
  TOOL_NAMES.WAIT,
  TOOL_NAMES.JAVASCRIPT,
  TOOL_NAMES.DRAG,
  TOOL_NAMES.HANDLE_DIALOG,
]);

async function captureReadPageSnapshot(
  tabId,
  filter = 'interactive',
  timeoutMs = DEFAULT_ACTION_TIMEOUT_MS,
  signal,
  waitDomReady = false
) {
  let finalTab;
  if (waitDomReady) {
    finalTab = await waitForTabDomReady(tabId, timeoutMs, signal);
  } else {
    finalTab = await resolveTargetTab(tabId);
  }

  const finalUrl = finalTab.url || finalTab.pendingUrl || '';
  const postNavSafety = safety.checkPreFlight({
    action: TOOL_NAMES.READ_PAGE,
    tabId: finalTab.id,
    tabUrl: finalUrl,
    requiresTab: true,
  });
  if (!postNavSafety.allowed) {
    throw postNavSafety.error;
  }

  const page = await readPageAcrossFrames(
    tabId,
    finalUrl,
    finalTab.title || '',
    {
      filter: filter === 'all' ? 'all' : 'interactive',
      depth: 15,
      maxChars: 50_000,
      viewportOnly: false,
      includeFrames: true,
      includeShadowDom: true,
    },
    isSubframeBlocked
  );

  return { tab: finalTab, page };
}

async function handleBatch(requestId, args, signal) {
  const preFlight = safety.checkPreFlight({ action: TOOL_NAMES.BATCH, requiresTab: false });
  if (!preFlight.allowed) throw preFlight.error;

  const batchStartedAt = Date.now();
  const steps = args.steps;
  const stopOnError = args.stopOnError !== false;
  const hasExplicitBatchTab = typeof args.tabId === 'number';

  let sharedTab = null;
  let sharedTabUrlStale = false;
  let overlayTabId = null;
  let lastTabId = hasExplicitBatchTab ? args.tabId : null;
  let lastDomain = '';

  const results = [];
  let completedSteps = 0;
  let stoppedOnError = false;

  const ensureBatchOverlay = (tabId) => {
    if (overlayTabId !== null || typeof tabId !== 'number') return;
    overlayTabId = tabId;
    markOverlayActive(tabId, buildOverlayLabel(TOOL_NAMES.BATCH, args));
  };

  try {
    for (let i = 0; i < steps.length; i++) {
      throwIfAborted(signal);

      const step = steps[i];
      const stepTool = TOOLS_BY_NAME[step.action];
      const rawStepParams = step.params && typeof step.params === 'object' ? step.params : {};
      const supportsTabId = Boolean(
        stepTool?.inputSchema?.properties &&
          Object.prototype.hasOwnProperty.call(stepTool.inputSchema.properties, 'tabId')
      );

      const stepHasExplicitTabId = typeof rawStepParams.tabId === 'number';
      let preResolvedTab;

      if (stepTool?.requiresTab && !stepHasExplicitTabId) {
        if (!sharedTab) {
          sharedTab = await resolveTargetTab(hasExplicitBatchTab ? args.tabId : undefined);
          sharedTabUrlStale = false;
        } else if (sharedTabUrlStale) {
          sharedTab = await resolveTargetTab(sharedTab.id);
          sharedTabUrlStale = false;
        }
        preResolvedTab = sharedTab;
        ensureBatchOverlay(sharedTab.id);
      } else if (stepTool?.requiresTab && stepHasExplicitTabId) {
        if (sharedTab && rawStepParams.tabId === sharedTab.id) {
          if (sharedTabUrlStale) {
            sharedTab = await resolveTargetTab(sharedTab.id);
            sharedTabUrlStale = false;
          }
          preResolvedTab = sharedTab;
        }
        ensureBatchOverlay(rawStepParams.tabId);
      }

      const inheritedTabId =
        !stepHasExplicitTabId && supportsTabId
          ? (preResolvedTab?.id ?? (hasExplicitBatchTab ? args.tabId : undefined))
          : undefined;
      const effectiveParams =
        inheritedTabId !== undefined ? { tabId: inheritedTabId, ...rawStepParams } : rawStepParams;

      const stepStartedAt = Date.now();
      try {
        const stepOutcome = await dispatchAction(requestId, step.action, effectiveParams, signal, {
          preResolvedTab,
          manageOverlay: false,
          skipValidation: true,
        });
        const stepDurationMs = Date.now() - stepStartedAt;

        if (typeof stepOutcome.tabId === 'number') {
          lastTabId = stepOutcome.tabId;
        }
        if (stepOutcome.domain) {
          lastDomain = stepOutcome.domain;
        }

        if (step.action === TOOL_NAMES.NAVIGATE && sharedTab && stepOutcome.data?.tabId === sharedTab.id) {
          sharedTab = {
            ...sharedTab,
            url: stepOutcome.data.url || sharedTab.url,
            title: stepOutcome.data.title ?? sharedTab.title,
            status: stepOutcome.data.status || sharedTab.status,
          };
          sharedTabUrlStale = false;
        } else if (
          (step.action === TOOL_NAMES.TABS_CREATE && effectiveParams.active !== false) ||
          step.action === TOOL_NAMES.TABS_FOCUS
        ) {
          if (!hasExplicitBatchTab && typeof stepOutcome.data?.tabId === 'number') {
            sharedTab = {
              id: stepOutcome.data.tabId,
              windowId: stepOutcome.data.windowId,
              url: stepOutcome.data.url || '',
              title: stepOutcome.data.title || '',
              active: true,
            };
            sharedTabUrlStale = false;
          }
        } else if (step.action === TOOL_NAMES.TABS_CLOSE) {
          if (sharedTab && Array.isArray(stepOutcome.data?.closedTabIds) && stepOutcome.data.closedTabIds.includes(sharedTab.id)) {
            sharedTab = null;
            sharedTabUrlStale = false;
          }
        } else if (BATCH_URL_MUTATING_ACTIONS.has(step.action)) {
          sharedTabUrlStale = true;
        }

        completedSteps++;
        results.push({
          index: i,
          action: step.action,
          ok: true,
          data: stepOutcome.data,
          durationMs: stepDurationMs,
        });
      } catch (err) {
        const stepDurationMs = Date.now() - stepStartedAt;
        const errorObj = normalizeError(err);
        results.push({
          index: i,
          action: step.action,
          ok: false,
          error: errorObj,
          durationMs: stepDurationMs,
        });

        if (errorObj.code === ERROR_CODES.PAUSED_BY_USER || signal?.aborted) {
          stoppedOnError = true;
          break;
        }
        if (stopOnError && step.continueOnError !== true) {
          stoppedOnError = true;
          break;
        }
      }
    }
  } finally {
    if (overlayTabId !== null) {
      markOverlayIdle(overlayTabId);
    }
  }

  return {
    tabId: lastTabId,
    domain: lastDomain,
    data: {
      ...(lastTabId !== null ? { tabId: lastTabId } : {}),
      totalSteps: steps.length,
      completedSteps,
      stoppedOnError,
      durationMs: Date.now() - batchStartedAt,
      results,
    },
  };
}

async function dispatchAction(requestId, action, params, signal, options = {}) {
  await safety.init();

  let args = params;
  if (!options.skipValidation) {
    const validation = validateToolArgs(action, params);
    if (!validation.ok) {
      throw validation.error;
    }
    args = validation.value;
  }
  const toolSpec = TOOLS_BY_NAME[action];

  if (action === TOOL_NAMES.BATCH) {
    return handleBatch(requestId, args, signal);
  }

  if (action === TOOL_NAMES.STATUS) {
    await refreshActiveTabCache();
    await queryAntigravityGroups();
    return {
      tabId: cachedActiveTab?.tabId ?? null,
      domain: extractHostname(cachedActiveTab?.url || ''),
      data: {
        extensionConnected: true,
        extensionId: chrome.runtime?.id || '',
        extensionVersion: chrome.runtime?.getManifest?.().version || '0.1.0',
        paused: safety.paused,
        controlledGroupId: getCachedControlledGroupId(),
        activeTab: cachedActiveTab,
        pendingDialog: getPendingDialog(),
        settings: safety.getBridgeSettingsSummary(),
      },
    };
  }

  // Non-tab-scoped tools: tabs_*, downloads, session_replay, history_search, bookmarks_search
  if (!toolSpec.requiresTab) {
    const targetUrl = action === TOOL_NAMES.TABS_CREATE ? args.url : undefined;
    const preFlight = safety.checkPreFlight({ action, targetUrl, requiresTab: false });
    if (!preFlight.allowed) throw preFlight.error;

    if (action === TOOL_NAMES.TABS_CREATE && targetUrl) {
      const confirm = await safety.requestConfirmationIfNeeded({
        requestId,
        action,
        params: args,
        targetUrl,
        signal,
      });
      if (!confirm.allowed) throw confirm.error;
    }

    let data;
    switch (action) {
      case TOOL_NAMES.TABS_LIST:
        data = await listTabs(args);
        if (Array.isArray(data.tabs)) {
          data.tabs = data.tabs.map((t) => ({
            ...t,
            lent: safety.isTabLent(t.tabId),
          }));
        }
        data.lendOnly = safety.settings.lendOnly;
        break;
      case TOOL_NAMES.TABS_CREATE:
        data = await createTab(args, {
          autoGroupTabs: safety.settings.autoGroupTabs,
          collapseAntigravityGroup: safety.settings.collapseAntigravityGroup,
        });
        safety.lendTab(data.tabId);
        if (args.readPage === true) {
          const snap = await captureReadPageSnapshot(
            data.tabId,
            args.readPageFilter,
            DEFAULT_ACTION_TIMEOUT_MS,
            signal,
            true
          );
          data.url = snap.tab.url || data.url;
          data.title = snap.tab.title || data.title;
          data.page = snap.page;
        }
        if (args.active !== false) {
          cachedActiveTab = { tabId: data.tabId, title: data.title || '', url: data.url || '' };
        }
        sendBridgeStateUpdate();
        break;
      case TOOL_NAMES.TABS_CLOSE:
        data = await closeTabs(args);
        for (const closedId of data.closedTabIds) {
          activeOverlayTabs.delete(closedId);
          void detachTab(closedId);
        }
        if (cachedActiveTab && data.closedTabIds.includes(cachedActiveTab.tabId)) {
          void refreshActiveTabCache();
        }
        break;
      case TOOL_NAMES.TABS_FOCUS:
        data = await focusTab(args);
        cachedActiveTab = { tabId: data.tabId, title: data.title || '', url: data.url || '' };
        sendBridgeStateUpdate();
        break;
      case TOOL_NAMES.DOWNLOADS:
        data = await handleDownloads(args, signal);
        break;
      case TOOL_NAMES.SESSION_REPLAY:
        data = dispatchSessionReplay(args);
        break;
      case TOOL_NAMES.HISTORY_SEARCH:
        data = await searchHistory(args);
        break;
      case TOOL_NAMES.BOOKMARKS_SEARCH:
        data = await searchBookmarks(args);
        break;
      default:
        throw makeError(ERROR_CODES.UNKNOWN_TOOL, `Unhandled tool: ${action}`);
    }

    return {
      tabId: data?.tabId ?? args.tabId ?? null,
      domain: extractHostname(data?.url || targetUrl || ''),
      data,
    };
  }

  // Tab-scoped tools
  const tab = options.preResolvedTab ?? (await resolveTargetTab(args.tabId));
  const tabUrl = tab.url || tab.pendingUrl || '';
  const navAction = action === TOOL_NAMES.NAVIGATE ? (args.action ?? (args.url ? 'url' : 'reload')) : null;
  const targetUrl = action === TOOL_NAMES.NAVIGATE && navAction === 'url' ? args.url : undefined;

  const preFlight = safety.checkPreFlight({
    action,
    tabId: tab.id,
    tabUrl,
    targetUrl,
    requiresTab: true,
  });
  if (!preFlight.allowed) throw preFlight.error;

  const domain = extractHostname(targetUrl || tabUrl);

  // Resolve target element info before confirmation gate when needed.
  let resolvedTarget = null;
  const clickButton = args.button ?? 'left';
  const clickCount = args.clickCount ?? 1;
  const clickModifiers = args.modifiers ?? [];
  const clickMethod = args.method ?? 'auto';
  const hasDomClickTarget = Boolean(args.ref || args.text || args.selector);
  const useDomFastClick =
    action === TOOL_NAMES.CLICK &&
    (clickMethod === 'dom' ||
      (clickMethod === 'auto' &&
        hasDomClickTarget &&
        clickButton === 'left' &&
        clickCount === 1 &&
        clickModifiers.length === 0));

  if (action === TOOL_NAMES.CLICK) {
    if (hasDomClickTarget && (!useDomFastClick || safety.settings.confirmSensitive)) {
      if (args.ref) {
        const res = await resolveRefInTab(tab.id, args.ref, { scrollIntoView: true });
        if (!res.ok) throw res.error || makeError(ERROR_CODES.ELEMENT_NOT_FOUND, `Element ${args.ref} not found.`);
        resolvedTarget = res.data;
      } else {
        const res = await sendToContentScript(
          tab.id,
          {
            type: EXT_MSG_TYPES.CS_RESOLVE_REF,
            text: args.text,
            selector: args.selector,
            scrollIntoView: true,
          },
          { frameId: 0 }
        );
        if (!res.ok) throw res.error || makeError(ERROR_CODES.ELEMENT_NOT_FOUND, 'Target element not found.');
        resolvedTarget = res.data;
      }
    } else if (!hasDomClickTarget && safety.settings.confirmSensitive) {
      const probe = await trySendToContentScript(
        tab.id,
        { type: EXT_MSG_TYPES.CS_RESOLVE_REF, x: args.x, y: args.y, scrollIntoView: false },
        { autoInject: true, frameId: 0 }
      );
      if (probe?.ok && probe.data) {
        resolvedTarget = probe.data;
      }
    }
  } else if (action === TOOL_NAMES.HOVER) {
    const hoverMethod = args.method || 'auto';
    const willUseDomFastHover =
      hoverMethod === 'dom' ||
      (hoverMethod === 'auto' &&
        Boolean(args.ref || args.text || args.selector) &&
        !isDebuggerAttached(tab.id));
    if (!willUseDomFastHover && args.ref) {
      const res = await resolveRefInTab(tab.id, args.ref, { scrollIntoView: true });
      if (!res.ok) throw res.error || makeError(ERROR_CODES.ELEMENT_NOT_FOUND, `Element ${args.ref} not found.`);
      resolvedTarget = res.data;
    } else if (!willUseDomFastHover && (args.text || args.selector)) {
      const res = await sendToContentScript(
        tab.id,
        {
          type: EXT_MSG_TYPES.CS_RESOLVE_REF,
          text: args.text,
          selector: args.selector,
          scrollIntoView: true,
        },
        { frameId: 0 }
      );
      if (!res.ok) throw res.error || makeError(ERROR_CODES.ELEMENT_NOT_FOUND, 'Hover target element not found.');
      resolvedTarget = res.data;
    }
  } else if (action === TOOL_NAMES.FORM_INPUT && safety.settings.confirmSensitive) {
    if (args.ref) {
      const probe = await resolveRefInTab(tab.id, args.ref, { scrollIntoView: false }).catch(() => null);
      if (probe?.ok && probe.data) {
        resolvedTarget = probe.data;
      }
    } else if (args.selector) {
      const probe = await trySendToContentScript(
        tab.id,
        { type: EXT_MSG_TYPES.CS_RESOLVE_REF, selector: args.selector, scrollIntoView: false },
        { autoInject: true, frameId: 0 }
      );
      if (probe?.ok && probe.data) {
        resolvedTarget = probe.data;
      }
    }
  } else if (action === TOOL_NAMES.KEY && args.key === 'Enter' && safety.settings.confirmSensitive) {
    const probe = await trySendToContentScript(
      tab.id,
      { type: EXT_MSG_TYPES.CS_RESOLVE_REF, checkActiveFormControl: true, scrollIntoView: false },
      { autoInject: true, frameId: 0 }
    );
    if (probe?.ok && probe.data) {
      resolvedTarget = probe.data;
    }
  }

  // Stage 4: Sensitive action confirmation gate
  const confirm = await safety.requestConfirmationIfNeeded({
    requestId,
    action,
    params: args,
    tabId: tab.id,
    tabUrl,
    targetUrl,
    targetInfo: resolvedTarget,
    signal,
  });
  if (!confirm.allowed) throw confirm.error;

  throwIfAborted(signal);

  const showOverlayForTool = options.manageOverlay !== false && action !== TOOL_NAMES.SCREENSHOT;
  if (showOverlayForTool) {
    markOverlayActive(tab.id, buildOverlayLabel(action, args, resolvedTarget));
  }

  try {
    let data;

    switch (action) {
      case TOOL_NAMES.NAVIGATE: {
        data = await navigateTab(args, signal, tab);
        if (args.readPage === true) {
          const needDomReady = (args.waitUntil ?? 'domcontentloaded') === 'none';
          const snap = await captureReadPageSnapshot(
            data.tabId,
            args.readPageFilter,
            args.timeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS,
            signal,
            needDomReady
          );
          data.url = snap.tab.url || data.url;
          data.title = snap.tab.title || data.title;
          data.status = snap.tab.status || data.status;
          data.page = snap.page;
        }
        if (tab.active) {
          cachedActiveTab = { tabId: data.tabId, title: data.title || '', url: data.url || '' };
        }
        break;
      }

      case TOOL_NAMES.READ_PAGE: {
        data = await readPageAcrossFrames(tab.id, tabUrl, tab.title || '', args, isSubframeBlocked);
        break;
      }

      case TOOL_NAMES.GET_PAGE_TEXT: {
        const res = await sendToContentScript(tab.id, {
          type: EXT_MSG_TYPES.CS_GET_PAGE_TEXT,
          selector: args.selector,
          maxChars: args.maxChars ?? 50_000,
          includeShadowDom: true,
        });
        if (!res.ok) throw res.error;
        data = {
          tabId: tab.id,
          url: tabUrl,
          title: tab.title || '',
          ...res.data,
        };
        break;
      }

      case TOOL_NAMES.FIND: {
        data = await findAcrossFrames(tab.id, tabUrl, args, isSubframeBlocked);
        break;
      }

      case TOOL_NAMES.SCREENSHOT: {
        data = await captureTabScreenshot(tab, args);
        break;
      }

      case TOOL_NAMES.CLICK: {
        const button = clickButton;
        const modifiers = clickModifiers;

        if (useDomFastClick) {
          const parsedRef = args.ref ? parseFrameRef(args.ref) : { frameId: 0, localRef: undefined };
          const domRes = await sendToContentScript(
            tab.id,
            {
              type: EXT_MSG_TYPES.CS_DOM_CLICK,
              ref: parsedRef.localRef,
              text: args.text,
              selector: args.selector,
              x: args.x,
              y: args.y,
              button,
              clickCount,
            },
            parsedRef.frameId > 0 ? { frameId: parsedRef.frameId } : {}
          );
          if (!domRes.ok) throw domRes.error;
          data = {
            tabId: tab.id,
            ...domRes.data,
            ...(args.ref ? { ref: args.ref } : {}),
            method: 'dom',
          };
          if (safety.settings.showOverlay && parsedRef.frameId === 0 && typeof data.x === 'number') {
            void trySendToContentScript(
              tab.id,
              { type: EXT_MSG_TYPES.CS_SHOW_CLICK_RIPPLE, x: data.x, y: data.y },
              { frameId: 0 }
            );
          }
        } else {
          const x = resolvedTarget?.cx ?? args.x;
          const y = resolvedTarget?.cy ?? args.y;

          if (safety.settings.showOverlay) {
            void trySendToContentScript(
              tab.id,
              { type: EXT_MSG_TYPES.CS_SHOW_CLICK_RIPPLE, x, y },
              { frameId: 0 }
            );
          }

          try {
            await cdpClick(tab.id, { x, y, button, clickCount, modifiers });
            data = {
              tabId: tab.id,
              x,
              y,
              ...(args.ref ? { ref: args.ref } : {}),
              button,
              clickCount,
              method: 'cdp',
              ...(resolvedTarget
                ? {
                    target: {
                      tag: resolvedTarget.tag,
                      role: resolvedTarget.role,
                      name: resolvedTarget.name,
                    },
                  }
                : {}),
            };
          } catch (err) {
            if (err?.code !== ERROR_CODES.DEBUGGER_ATTACH_FAILED) throw err;
            const parsedRef = args.ref ? parseFrameRef(args.ref) : { frameId: 0, localRef: undefined };
            const domRes = await sendToContentScript(
              tab.id,
              {
                type: EXT_MSG_TYPES.CS_DOM_CLICK,
                ref: parsedRef.localRef,
                text: args.text,
                selector: args.selector,
                x,
                y,
                button,
                clickCount,
              },
              parsedRef.frameId > 0 ? { frameId: parsedRef.frameId } : {}
            );
            if (!domRes.ok) throw domRes.error;
            data = {
              tabId: tab.id,
              x,
              y,
              ...(args.ref ? { ref: args.ref } : {}),
              button,
              clickCount,
              ...domRes.data,
              ...(args.ref ? { ref: args.ref } : {}),
              method: 'dom_fallback',
            };
          }
        }

        if (args.readPage === true) {
          const snap = await captureReadPageSnapshot(
            tab.id,
            args.readPageFilter,
            DEFAULT_ACTION_TIMEOUT_MS,
            signal,
            false
          );
          data.page = snap.page;
        }
        break;
      }

      case TOOL_NAMES.HOVER: {
        const hoverMethod = args.method || 'auto';
        const hasDomTarget = Boolean(args.ref || args.text || args.selector);
        const useDomFastHover =
          hoverMethod === 'dom' ||
          (hoverMethod === 'auto' && hasDomTarget && !isDebuggerAttached(tab.id));

        if (useDomFastHover) {
          const parsedRef = args.ref ? parseFrameRef(args.ref) : { frameId: 0, localRef: undefined };
          const domRes = await sendToContentScript(
            tab.id,
            {
              type: EXT_MSG_TYPES.CS_DOM_HOVER,
              ref: parsedRef.localRef,
              text: args.text,
              selector: args.selector,
              x: args.x,
              y: args.y,
            },
            parsedRef.frameId > 0 ? { frameId: parsedRef.frameId } : {}
          );
          if (!domRes.ok) throw domRes.error;
          const resolvedRef = args.ref || domRes.data?.ref;
          data = {
            tabId: tab.id,
            ...domRes.data,
            ...(resolvedRef ? { ref: resolvedRef } : {}),
            method: 'dom',
          };
          if (args.readPage === true) {
            const snap = await captureReadPageSnapshot(tab.id, args.readPageFilter, DEFAULT_ACTION_TIMEOUT_MS, signal, false);
            data.page = snap.page;
          }
          break;
        }

        const x = resolvedTarget?.cx ?? args.x;
        const y = resolvedTarget?.cy ?? args.y;
        try {
          await cdpHover(tab.id, { x, y });
          data = {
            tabId: tab.id,
            x,
            y,
            ...(args.ref ? { ref: args.ref } : {}),
            method: 'cdp',
          };
        } catch (err) {
          if (err?.code !== ERROR_CODES.DEBUGGER_ATTACH_FAILED) throw err;
          const parsedRef = args.ref ? parseFrameRef(args.ref) : { frameId: 0, localRef: undefined };
          const domRes = await sendToContentScript(
            tab.id,
            {
              type: EXT_MSG_TYPES.CS_DOM_HOVER,
              ref: parsedRef.localRef,
              text: args.text,
              selector: args.selector,
              x,
              y,
            },
            parsedRef.frameId > 0 ? { frameId: parsedRef.frameId } : {}
          );
          if (!domRes.ok) throw domRes.error;
          data = {
            tabId: tab.id,
            x,
            y,
            ...(args.ref ? { ref: args.ref } : {}),
            method: 'dom_fallback',
          };
        }
        if (args.readPage === true) {
          const snap = await captureReadPageSnapshot(tab.id, args.readPageFilter, DEFAULT_ACTION_TIMEOUT_MS, signal, false);
          data.page = snap.page;
        }
        break;
      }

      case TOOL_NAMES.DRAG: {
        let fromX = args.fromX;
        let fromY = args.fromY;
        let toX = args.toX;
        let toY = args.toY;

        if (args.fromRef) {
          const fromRes = await resolveRefInTab(tab.id, args.fromRef, { scrollIntoView: true });
          if (!fromRes.ok) {
            throw fromRes.error || makeError(ERROR_CODES.ELEMENT_NOT_FOUND, `Element ${args.fromRef} not found.`);
          }
          fromX = fromRes.data.cx;
          fromY = fromRes.data.cy;
        }
        if (args.toRef) {
          const toRes = await resolveRefInTab(tab.id, args.toRef, { scrollIntoView: true });
          if (!toRes.ok) {
            throw toRes.error || makeError(ERROR_CODES.ELEMENT_NOT_FOUND, `Element ${args.toRef} not found.`);
          }
          toX = toRes.data.cx;
          toY = toRes.data.cy;
        }

        const dragRes = await cdpDrag(tab.id, {
          fromX,
          fromY,
          toX,
          toY,
          steps: args.steps ?? 10,
          button: args.button ?? 'left',
        });

        data = {
          tabId: tab.id,
          from: {
            x: dragRes.from.x,
            y: dragRes.from.y,
            ...(args.fromRef ? { ref: args.fromRef } : {}),
          },
          to: {
            x: dragRes.to.x,
            y: dragRes.to.y,
            ...(args.toRef ? { ref: args.toRef } : {}),
          },
          steps: dragRes.steps,
          button: dragRes.button,
          method: 'cdp',
        };
        break;
      }

      case TOOL_NAMES.UPLOAD_FILE: {
        let targetSelector = args.selector;
        let cleanupMarker = null;
        let cleanupFrameId = 0;

        if (args.ref) {
          const parsedRef = parseFrameRef(args.ref);
          cleanupFrameId = parsedRef.frameId;
          const res = await resolveRefInTab(tab.id, args.ref, {
            scrollIntoView: false,
            markForUpload: true,
          });
          if (!res.ok) {
            throw res.error || makeError(ERROR_CODES.ELEMENT_NOT_FOUND, `Element ${args.ref} not found.`);
          }
          targetSelector = res.data.uploadSelector;
          cleanupMarker = res.data.uploadMarker;
        }

        try {
          await cdpSetFileInputFiles(tab.id, {
            selector: targetSelector,
            files: args.files,
          });
        } finally {
          if (cleanupMarker) {
            void trySendToContentScript(
              tab.id,
              { type: EXT_MSG_TYPES.CS_RESOLVE_REF, clearUploadMarker: cleanupMarker },
              cleanupFrameId > 0 ? { frameId: cleanupFrameId } : { frameId: 0 }
            );
          }
        }

        data = {
          tabId: tab.id,
          ...(args.ref ? { ref: args.ref } : {}),
          ...(args.selector ? { selector: args.selector } : {}),
          fileCount: args.files.length,
          files: args.files,
        };
        break;
      }

      case TOOL_NAMES.HANDLE_DIALOG: {
        data = await cdpHandleDialog(tab.id, {
          accept: args.accept,
          promptText: args.promptText,
        });
        break;
      }

      case TOOL_NAMES.EMULATE: {
        data = await cdpEmulate(tab.id, args);
        break;
      }

      case TOOL_NAMES.TYPE: {
        const typeMethod = args.method || 'auto';
        const delayMs = args.delayMs ?? 0;
        const parsedRef = args.ref ? parseFrameRef(args.ref) : { frameId: 0, localRef: undefined };
        const canTryDomFast =
          typeMethod === 'dom' ||
          (typeMethod === 'auto' && delayMs <= 0 && !isDebuggerAttached(tab.id) && !safety.settings.confirmSensitive);

        if (canTryDomFast) {
          const domRes = await sendToContentScript(
            tab.id,
            {
              type: EXT_MSG_TYPES.CS_FORM_INPUT,
              ref: parsedRef.localRef,
              selector: args.selector,
              allowActiveFallback: !args.ref && !args.selector,
              value: args.text,
              append: !args.clear,
              submit: Boolean(args.submit),
            },
            parsedRef.frameId > 0 ? { frameId: parsedRef.frameId } : {}
          );

          if (domRes.ok) {
            const effectiveRef = args.ref || domRes.data?.ref || undefined;
            data = {
              tabId: tab.id,
              ...(effectiveRef ? { ref: effectiveRef } : {}),
              length: args.text.length,
              cleared: Boolean(args.clear),
              submitted: Boolean(args.submit),
              method: 'dom',
            };
            if (args.readPage === true) {
              const snap = await captureReadPageSnapshot(tab.id, args.readPageFilter, DEFAULT_ACTION_TIMEOUT_MS, signal, false);
              data.page = snap.page;
            }
            break;
          }
          if (typeMethod === 'dom' || (domRes.error?.code !== 'NO_ACTIVE_INPUT' && domRes.error?.code !== 'INVALID_PARAMS')) {
            throw domRes.error;
          }
        }

        let refTarget = null;
        if (args.ref) {
          const res = await resolveRefInTab(tab.id, args.ref, { scrollIntoView: true });
          if (!res.ok) throw res.error;
          refTarget = res.data;
        } else if (args.selector) {
          const res = await sendToContentScript(tab.id, {
            type: EXT_MSG_TYPES.CS_RESOLVE_REF,
            selector: args.selector,
            scrollIntoView: true,
          });
          if (!res.ok) throw res.error;
          refTarget = res.data;
        }

        try {
          if (refTarget) {
            await cdpClick(tab.id, { x: refTarget.cx, y: refTarget.cy });
          }
          if (args.clear) {
            await cdpClearFocused(tab.id);
          }
          await cdpType(tab.id, { text: args.text, delayMs });
          if (args.submit) {
            await cdpKey(tab.id, { key: 'Enter' });
          }
          data = {
            tabId: tab.id,
            ...(args.ref ? { ref: args.ref } : {}),
            length: args.text.length,
            cleared: Boolean(args.clear),
            submitted: Boolean(args.submit),
            method: 'cdp',
          };
          if (args.readPage === true) {
            const snap = await captureReadPageSnapshot(tab.id, args.readPageFilter, DEFAULT_ACTION_TIMEOUT_MS, signal, false);
            data.page = snap.page;
          }
        } catch (err) {
          if (err?.code !== ERROR_CODES.DEBUGGER_ATTACH_FAILED || (!args.ref && !args.selector)) throw err;
          const domRes = await sendToContentScript(
            tab.id,
            {
              type: EXT_MSG_TYPES.CS_FORM_INPUT,
              ref: parsedRef.localRef,
              selector: args.selector,
              value: args.text,
              append: !args.clear,
              submit: Boolean(args.submit),
            },
            parsedRef.frameId > 0 ? { frameId: parsedRef.frameId } : {}
          );
          if (!domRes.ok) throw domRes.error;
          data = {
            tabId: tab.id,
            ...(args.ref ? { ref: args.ref } : {}),
            length: args.text.length,
            cleared: Boolean(args.clear),
            submitted: Boolean(args.submit),
            method: 'dom_fallback',
          };
        }
        break;
      }

      case TOOL_NAMES.KEY: {
        const modifiers = args.modifiers ?? [];
        const repeat = args.repeat ?? 1;
        await cdpKey(tab.id, { key: args.key, modifiers, repeat });
        data = {
          tabId: tab.id,
          key: args.key,
          modifiers,
          repeat,
          method: 'cdp',
        };
        break;
      }

      case TOOL_NAMES.SCROLL: {
        const useDomDirectly = Boolean(args.to || (args.ref && args.intoView) || args.ref);
        if (useDomDirectly) {
          const parsedRef = args.ref ? parseFrameRef(args.ref) : { frameId: 0, localRef: undefined };
          const domRes = await sendToContentScript(
            tab.id,
            {
              type: EXT_MSG_TYPES.CS_DOM_SCROLL,
              ...args,
              ...(parsedRef.localRef ? { ref: parsedRef.localRef } : {}),
            },
            parsedRef.frameId > 0 ? { frameId: parsedRef.frameId } : {}
          );
          if (!domRes.ok) throw domRes.error;
          data = { tabId: tab.id, ...domRes.data, method: 'dom_fallback' };
        } else {
          const amount = args.amount ?? 600;
          let deltaX = args.deltaX ?? 0;
          let deltaY = args.deltaY ?? 0;
          if (args.direction === 'down') deltaY = amount;
          else if (args.direction === 'up') deltaY = -amount;
          else if (args.direction === 'right') deltaX = amount;
          else if (args.direction === 'left') deltaX = -amount;

          let wheelX = typeof args.x === 'number' ? args.x : Math.round((tab.width || 0) / 2);
          let wheelY = typeof args.y === 'number' ? args.y : Math.round((tab.height || 0) / 2);
          if (!wheelX || !wheelY) {
            const metrics = await getViewportMetricsFast(tab.id, tab);
            wheelX = typeof args.x === 'number' ? args.x : Math.round((metrics.width || 800) / 2);
            wheelY = typeof args.y === 'number' ? args.y : Math.round((metrics.height || 600) / 2);
          }

          try {
            await cdpScroll(tab.id, { x: wheelX, y: wheelY, deltaX, deltaY });
            const posRes = await trySendToContentScript(
              tab.id,
              { type: EXT_MSG_TYPES.CS_DOM_SCROLL, measureOnly: true },
              { autoInject: true, frameId: 0 }
            );
            data = {
              tabId: tab.id,
              scrollX: posRes?.data?.scrollX ?? 0,
              scrollY: posRes?.data?.scrollY ?? 0,
              scrollWidth: posRes?.data?.scrollWidth ?? 0,
              scrollHeight: posRes?.data?.scrollHeight ?? 0,
              method: 'cdp',
            };
          } catch (err) {
            if (err?.code !== ERROR_CODES.DEBUGGER_ATTACH_FAILED) throw err;
            const domRes = await sendToContentScript(tab.id, {
              type: EXT_MSG_TYPES.CS_DOM_SCROLL,
              ...args,
            });
            if (!domRes.ok) throw domRes.error;
            data = { tabId: tab.id, ...domRes.data, method: 'dom_fallback' };
          }
        }
        break;
      }

      case TOOL_NAMES.FORM_INPUT: {
        const parsedRef = args.ref ? parseFrameRef(args.ref) : { frameId: 0, localRef: undefined };
        const res = await sendToContentScript(
          tab.id,
          {
            type: EXT_MSG_TYPES.CS_FORM_INPUT,
            ref: parsedRef.localRef,
            selector: args.selector,
            value: args.value,
          },
          parsedRef.frameId > 0 ? { frameId: parsedRef.frameId } : {}
        );
        if (!res.ok) throw res.error;
        const resolvedRef = args.ref || res.data?.ref;
        data = {
          tabId: tab.id,
          ...res.data,
          ...(resolvedRef ? { ref: resolvedRef } : {}),
        };
        if (args.readPage === true) {
          const snap = await captureReadPageSnapshot(tab.id, args.readPageFilter, DEFAULT_ACTION_TIMEOUT_MS, signal, false);
          data.page = snap.page;
        }
        break;
      }

      case TOOL_NAMES.WAIT: {
        data = await handleWait(tab, args, signal);
        break;
      }

      case TOOL_NAMES.JAVASCRIPT: {
        try {
          data = await cdpEvaluate(tab.id, {
            code: args.code,
            awaitPromise: args.awaitPromise ?? true,
            timeoutMs: args.timeoutMs ?? 10_000,
          });
        } catch (err) {
          if (err?.code !== ERROR_CODES.DEBUGGER_ATTACH_FAILED) throw err;
          data = await handleJavascriptScriptingFallback(tab.id, {
            code: args.code,
            awaitPromise: args.awaitPromise ?? true,
          });
        }
        break;
      }

      case TOOL_NAMES.READ_CONSOLE: {
        data = await readConsole(tab.id, args);
        break;
      }

      case TOOL_NAMES.READ_NETWORK: {
        data = await readNetwork(tab.id, args);
        break;
      }

      case TOOL_NAMES.REQUEST_HANDOFF: {
        // Focus the tab and detach CDP so Chrome's debugging infobar doesn't block 2FA/passkeys/login.
        await focusTab({ tabId: tab.id, focusWindow: true }).catch(() => {});
        await detachTab(tab.id).catch(() => {});
        const handoffReason = args.reason || 'custom';
        const handoffOutcome = await safety.requestHandoff({
          requestId,
          tabId: tab.id,
          reason: handoffReason,
          message: args.message,
          domain,
          timeoutMs: args.timeoutMs,
        });
        if (!handoffOutcome.resumed) {
          const isTimeout = handoffOutcome.reason === 'timeout';
          const err = new Error(
            isTimeout
              ? `Human handoff timed out waiting for user to continue on ${domain || 'tab'}.`
              : `Human handoff cancelled by user (${handoffOutcome.reason || 'cancelled'}).`
          );
          err.code = isTimeout ? ERROR_CODES.TIMEOUT : ERROR_CODES.USER_DENIED_ACTION;
          throw err;
        }
        const refreshed = await chrome.tabs.get(tab.id).catch(() => tab);
        data = {
          tabId: tab.id,
          resumed: true,
          reason: handoffReason,
          elapsedMs: handoffOutcome.elapsedMs ?? 0,
          url: refreshed?.url || tabUrl,
          title: refreshed?.title || tab.title || '',
        };
        break;
      }

      default:
        throw makeError(ERROR_CODES.UNKNOWN_TOOL, `Unknown tool: ${action}`);
    }

    return {
      tabId: tab.id,
      domain,
      url: tabUrl,
      title: tab.title || '',
      data,
    };
  } finally {
    if (showOverlayForTool) {
      markOverlayIdle(tab.id);
    }
  }
}

async function recordReplayStepAsync({
  action,
  summary,
  domain,
  tabId,
  url,
  title,
  ok,
  durationMs,
  errorCode,
  existingBase64,
  existingMimeType,
}) {
  if (!replay.isRecording) return;
  if (action === TOOL_NAMES.SESSION_REPLAY || action === TOOL_NAMES.STATUS) return;

  let thumbnailBase64 = existingBase64 || null;
  let thumbnailMimeType = existingMimeType || 'image/jpeg';

  if (!thumbnailBase64 && replay.captureThumbnails && typeof tabId === 'number') {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab?.active && tab.windowId !== undefined) {
        const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
          format: 'jpeg',
          quality: 45,
        });
        thumbnailBase64 = dataUrl.replace(/^data:image\/[^;]+;base64,/, '');
        thumbnailMimeType = 'image/jpeg';
      }
    } catch {
      // Non-fatal: record step without thumbnail if tab cannot be captured
    }
  }

  replay.recordStep({
    action,
    summary,
    domain,
    tabId,
    url: url || cachedActiveTab?.url || '',
    title: title || cachedActiveTab?.title || '',
    ok,
    durationMs,
    errorCode,
    thumbnailBase64,
    thumbnailMimeType,
  });
}

async function handleBridgeMessage(msg) {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === WS_MSG_TYPES.CANCEL) {
    const id = msg.id;
    if (typeof id === 'string') {
      const controller = inFlightRequests.get(id);
      if (controller) {
        controller.abort(msg.reason || 'cancelled');
        inFlightRequests.delete(id);
      }
      safety.cancelConfirmation(id, msg.reason || 'cancelled');
      safety.resolveHandoff(id, { resumed: false, reason: msg.reason || 'cancelled' });
    }
    return;
  }

  if (msg.type !== WS_MSG_TYPES.REQUEST) return;

  const id = String(msg.id || '');
  const action = String(msg.action || '');
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
  const startedAt = Date.now();

  const controller = new AbortController();
  inFlightRequests.set(id, controller);

  let tabId = typeof params.tabId === 'number' ? params.tabId : null;
  let domain = extractHostname(params.url || '');

  try {
    const result = await dispatchAction(id, action, params, controller.signal);
    const durationMs = Date.now() - startedAt;
    tabId = result.tabId ?? tabId;
    domain = result.domain || domain;

    wsClient.send(
      makeMessage(WS_MSG_TYPES.RESPONSE, {
        id,
        ok: true,
        data: result.data,
        durationMs,
      })
    );

    const firstBatchFailure =
      action === TOOL_NAMES.BATCH && Array.isArray(result.data?.results)
        ? result.data.results.find((stepRes) => stepRes && stepRes.ok === false)
        : null;
    const summary = buildActionSummary(action, params, domain);
    const stepOk = !firstBatchFailure;
    const stepErrorCode = firstBatchFailure?.error?.code || null;

    safety.recordAction({
      action,
      tabId,
      domain,
      summary,
      durationMs,
      ok: stepOk,
      errorCode: stepErrorCode,
      params,
      resultPreview: result.data,
    });

    if (replay.isRecording) {
      void recordReplayStepAsync({
        action,
        summary,
        domain,
        tabId,
        url: result.data?.url || result.url || '',
        title: result.data?.title || result.title || '',
        ok: stepOk,
        durationMs,
        errorCode: stepErrorCode,
        existingBase64: action === TOOL_NAMES.SCREENSHOT ? result.data?.base64 : null,
        existingMimeType: action === TOOL_NAMES.SCREENSHOT ? result.data?.mimeType : undefined,
      });
    }
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const errorObj = normalizeError(err);

    wsClient.send(
      makeMessage(WS_MSG_TYPES.RESPONSE, {
        id,
        ok: false,
        error: errorObj,
        durationMs,
      })
    );

    const summary = buildActionSummary(action, params, domain);
    safety.recordAction({
      action,
      tabId,
      domain,
      summary,
      durationMs,
      ok: false,
      errorCode: errorObj.code,
      params,
      resultPreview: errorObj,
    });

    if (replay.isRecording) {
      void recordReplayStepAsync({
        action,
        summary,
        domain,
        tabId,
        url: '',
        title: '',
        ok: false,
        durationMs,
        errorCode: errorObj.code,
      });
    }
  } finally {
    inFlightRequests.delete(id);
  }
}

async function handleInternalMessage(msg, sender) {
  await safety.init();

  switch (msg?.type) {
    case EXT_MSG_TYPES.UI_GET_STATE: {
      await Promise.all([refreshActiveTabCache(), queryAntigravityGroups()]);
      void wsClient.ensureConnected();
      const snapshot = buildUiStateSnapshot();
      return { ok: true, ...snapshot, state: snapshot };
    }

    case EXT_MSG_TYPES.UI_SET_PAUSED: {
      await setPausedState(Boolean(msg.paused));
      const snapshot = buildUiStateSnapshot();
      return { ok: true, ...snapshot, state: snapshot };
    }

    case EXT_MSG_TYPES.UI_EMERGENCY_STOP: {
      await triggerEmergencyStop();
      const snapshot = buildUiStateSnapshot();
      return { ok: true, ...snapshot, state: snapshot };
    }

    case EXT_MSG_TYPES.UI_UPDATE_SETTINGS: {
      await safety.updateSettings({
        confirmSensitive: msg.confirmSensitive,
        autoGroupTabs: msg.autoGroupTabs,
        collapseAntigravityGroup: msg.collapseAntigravityGroup,
        lendOnly: msg.lendOnly,
        showOverlay: msg.showOverlay,
        blockedDomains: msg.blockedDomains,
        trustedDomains: msg.trustedDomains,
      });
      if (msg.showOverlay === false) {
        await hideAllOverlays();
      }
      const snapshot = buildUiStateSnapshot();
      return { ok: true, ...snapshot, state: snapshot };
    }

    case EXT_MSG_TYPES.UI_UPDATE_CONNECTION: {
      await wsClient.updateConnectionConfig({
        host: msg.host,
        useTls: msg.useTls,
        port: msg.port,
        token: msg.token,
        useLocalConfig: msg.useLocalConfig,
      });
      const snapshot = buildUiStateSnapshot();
      return { ok: true, ...snapshot, state: snapshot };
    }

    case EXT_MSG_TYPES.UI_RECONNECT: {
      await wsClient.reconnect();
      const snapshot = buildUiStateSnapshot();
      return { ok: true, ...snapshot, state: snapshot };
    }

    case EXT_MSG_TYPES.UI_CLEAR_LOGS: {
      await safety.clearActionLog();
      const snapshot = buildUiStateSnapshot();
      return { ok: true, ...snapshot, state: snapshot };
    }

    case EXT_MSG_TYPES.UI_CONFIRM_DECISION: {
      const resolved = await safety.resolveConfirmation(
        String(msg.requestId || ''),
        Boolean(msg.approved),
        Boolean(msg.trustDomain)
      );
      const snapshot = buildUiStateSnapshot();
      return { ok: true, resolved, ...snapshot, state: snapshot };
    }

    case EXT_MSG_TYPES.UI_HANDOFF_DECISION: {
      const resolved = safety.resolveHandoff(String(msg.requestId || ''), {
        resumed: Boolean(msg.resumed),
        reason: msg.resumed ? 'user_continued' : 'user_cancelled',
      });
      const snapshot = buildUiStateSnapshot();
      return { ok: true, resolved, ...snapshot, state: snapshot };
    }

    case EXT_MSG_TYPES.UI_LEND_TAB: {
      const targetTabId =
        typeof msg.tabId === 'number' ? msg.tabId : cachedActiveTab?.tabId;
      if (typeof targetTabId === 'number') {
        safety.lendTab(targetTabId);
      }
      const snapshot = buildUiStateSnapshot();
      return { ok: true, ...snapshot, state: snapshot };
    }

    case EXT_MSG_TYPES.UI_UNLEND_TAB: {
      const targetTabId =
        typeof msg.tabId === 'number' ? msg.tabId : cachedActiveTab?.tabId;
      if (typeof targetTabId === 'number') {
        safety.unlendTab(targetTabId);
      }
      const snapshot = buildUiStateSnapshot();
      return { ok: true, ...snapshot, state: snapshot };
    }

    case EXT_MSG_TYPES.UI_BLOCK_DOMAIN: {
      await safety.blockDomain(msg.pattern);
      const snapshot = buildUiStateSnapshot();
      return { ok: true, ...snapshot, state: snapshot };
    }

    case EXT_MSG_TYPES.UI_UNBLOCK_DOMAIN: {
      await safety.unblockDomain(msg.pattern);
      const snapshot = buildUiStateSnapshot();
      return { ok: true, ...snapshot, state: snapshot };
    }

    case EXT_MSG_TYPES.UI_REPLAY_ACTION: {
      const actionResult = dispatchSessionReplay({
        action: msg.action,
        captureThumbnails: msg.captureThumbnails,
        maxFrames: msg.maxFrames,
        format: msg.format,
      });
      const snapshot = buildUiStateSnapshot();
      return { ok: true, ...actionResult, ...snapshot, state: snapshot };
    }

    case EXT_MSG_TYPES.CS_USER_PAUSE: {
      await setPausedState(true);
      return { ok: true, paused: true };
    }

    case EXT_MSG_TYPES.CS_USER_STOP: {
      await triggerEmergencyStop();
      return { ok: true, paused: true, stopped: true };
    }

    case EXT_MSG_TYPES.CS_CONFIRM_RESPONSE: {
      const resolved = await safety.resolveConfirmation(
        String(msg.requestId || ''),
        Boolean(msg.approved),
        Boolean(msg.trustDomain)
      );
      return { ok: true, resolved, tabId: sender?.tab?.id ?? null };
    }

    case EXT_MSG_TYPES.CS_HANDOFF_RESPONSE: {
      const resolved = safety.resolveHandoff(String(msg.requestId || ''), {
        resumed: Boolean(msg.resumed),
        reason: msg.resumed ? 'user_continued' : 'user_cancelled',
      });
      return { ok: true, resolved, tabId: sender?.tab?.id ?? null };
    }

    default:
      return {
        ok: false,
        error: makeError(ERROR_CODES.INVALID_PARAMS, `Unknown message type: ${String(msg?.type)}`),
      };
  }
}

// --- Chrome MV3 Event Listeners ---

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm?.name === KEEPALIVE_ALARM_NAME) {
    void wsClient.ensureConnected();
  }
});

chrome.runtime.onInstalled.addListener(() => {
  ensureKeepaliveAlarm();
  void boot();
});

chrome.runtime.onStartup.addListener(() => {
  ensureKeepaliveAlarm();
  void boot();
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'ui') return;
  uiPorts.add(port);

  port.onDisconnect.addListener(() => {
    uiPorts.delete(port);
  });

  void (async () => {
    await safety.init();
    await Promise.all([refreshActiveTabCache(), queryAntigravityGroups()]);
    void wsClient.ensureConnected();
    const snapshot = buildUiStateSnapshot();
    try {
      port.postMessage({
        type: EXT_MSG_TYPES.UI_STATE_PUSH,
        ...snapshot,
        state: snapshot,
      });
    } catch {
      uiPorts.delete(port);
    }
  })();
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return false;
  if (
    msg.type.startsWith('cs_') &&
    msg.type !== EXT_MSG_TYPES.CS_USER_PAUSE &&
    msg.type !== EXT_MSG_TYPES.CS_USER_STOP &&
    msg.type !== EXT_MSG_TYPES.CS_CONFIRM_RESPONSE &&
    msg.type !== EXT_MSG_TYPES.CS_HANDOFF_RESPONSE
  ) {
    return false;
  }

  handleInternalMessage(msg, sender)
    .then((res) => sendResponse(res))
    .catch((err) => sendResponse({ ok: false, error: normalizeError(err) }));
  return true;
});

function scheduleActiveTabRefresh() {
  if (activeTabRefreshTimer !== null) return;
  activeTabRefreshTimer = setTimeout(() => {
    activeTabRefreshTimer = null;
    void refreshActiveTabCache().then(() => {
      if (uiPorts.size > 0) {
        scheduleUiBroadcast();
      }
    });
  }, 200);
}

if (chrome.tabs?.onActivated) {
  chrome.tabs.onActivated.addListener(() => {
    invalidateActiveTabCache();
    scheduleActiveTabRefresh();
  });
}

if (chrome.tabs?.onUpdated) {
  chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
    if (tab?.active && (changeInfo.url || changeInfo.title || changeInfo.status === 'complete')) {
      invalidateActiveTabCache();
      scheduleActiveTabRefresh();
    }
  });
}

if (chrome.tabs?.onRemoved) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    invalidateActiveTabCache();
    activeOverlayTabs.delete(tabId);
    safety.unlendTab(tabId);
    scheduleActiveTabRefresh();
  });
}

export { dispatchAction, safety };

// Start immediately on service worker evaluation (unless imported by tests/benchmarks)
if (!globalThis.__ANTIGRAVITY_SW_SKIP_BOOT__) {
  void boot();
}
