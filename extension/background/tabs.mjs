/**
 * Antigravity Chrome — Tab, Tab Group, Navigation, Multi-Frame & Content-Script Manager
 *
 * Implements:
 * - chrome_tabs_list / chrome_tabs_create / chrome_tabs_close / chrome_tabs_focus
 * - chrome_navigate (url / back / forward / reload, default waitUntil: 'domcontentloaded')
 * - Antigravity tab group creation & reuse (title: 'Antigravity', color: 'purple')
 * - Active controllable tab resolution
 * - Fast-path direct sendToContentScript (lazy injection only on missing-receiver error)
 * - Frame-scoped ref routing (`ref_N` & `f<frameId>_ref_<N>`), multi-frame aggregation,
 *   and iframe viewport coordinate translation
 */

import {
  DEFAULT_ACTION_TIMEOUT_MS,
  ERROR_CODES,
  EXT_MSG_TYPES,
  isRestrictedUrl,
  parseFrameRef,
} from '../shared/protocol.mjs';

export { parseFrameRef };

export const ANTIGRAVITY_GROUP_TITLE = 'Antigravity';
export const ANTIGRAVITY_GROUP_COLOR = 'purple';

const MISSING_RECEIVER_RE = /receiving end does not exist|could not establish connection/i;

let cachedControlledGroupId = null;

const ACTIVE_TAB_CACHE_TTL_MS = 1500;
const SUBFRAME_CACHE_TTL_MS = 1500;
let cachedActiveTabEntry = null;
let inFlightActiveTabPromise = null;
let tabCacheListenersBound = false;
/** @type {Map<number, { result: { subframes: any[], frameById: Map<number, any> }, expiresAt: number, getAllFramesFn: any, isBlockedUrlFn: any }>} */
const cachedSubframesByTab = new Map();

export function invalidateActiveTabCache() {
  cachedActiveTabEntry = null;
}

export function invalidateSubframeCache(tabId) {
  if (typeof tabId === 'number') {
    cachedSubframesByTab.delete(tabId);
  } else {
    cachedSubframesByTab.clear();
  }
}

export function setCachedActiveTab(tab) {
  if (!tab || tab.id === undefined) {
    cachedActiveTabEntry = null;
    return;
  }
  cachedActiveTabEntry = {
    tab,
    expiresAt: Date.now() + ACTIVE_TAB_CACHE_TTL_MS,
    queryFn: chrome?.tabs?.query,
  };
}

function bindTabCacheListenersOnce() {
  if (tabCacheListenersBound || typeof chrome === 'undefined') return;
  tabCacheListenersBound = true;
  chrome.tabs?.onActivated?.addListener?.(() => invalidateActiveTabCache());
  chrome.tabs?.onRemoved?.addListener?.((tabId) => {
    cachedSubframesByTab.delete(tabId);
    if (cachedActiveTabEntry?.tab?.id === tabId) {
      cachedActiveTabEntry = null;
    }
  });
  chrome.tabs?.onUpdated?.addListener?.((tabId, changeInfo, tab) => {
    if (changeInfo?.url || changeInfo?.status === 'loading' || changeInfo?.status === 'complete') {
      cachedSubframesByTab.delete(tabId);
    }
    if (cachedActiveTabEntry?.tab?.id === tabId) {
      if (tab) {
        setCachedActiveTab(tab);
      } else {
        invalidateActiveTabCache();
      }
    }
  });
  chrome.webNavigation?.onCommitted?.addListener?.((details) => {
    if (typeof details?.tabId === 'number') {
      cachedSubframesByTab.delete(details.tabId);
    }
  });
  chrome.webNavigation?.onCompleted?.addListener?.((details) => {
    if (typeof details?.tabId === 'number') {
      cachedSubframesByTab.delete(details.tabId);
    }
  });
  chrome.windows?.onFocusChanged?.addListener?.(() => invalidateActiveTabCache());
}

function codedError(code, message, details) {
  const err = new Error(message);
  err.code = code;
  if (details && typeof details === 'object') {
    err.details = details;
  }
  return err;
}

/**
 * Format a local content-script ref (`ref_N`) into a frame-scoped ref (`f<frameId>_ref_<N>` for subframes).
 * @param {number} frameId
 * @param {string} localRef
 * @returns {string}
 */
export function formatFrameRef(frameId, localRef) {
  if (!frameId || frameId === 0) return localRef;
  return `f${frameId}_${localRef}`;
}

function isSameDocumentHashNav(fromUrl, toUrl) {
  if (!fromUrl || !toUrl) return false;
  try {
    const a = new URL(fromUrl);
    const b = new URL(toUrl);
    return (
      a.origin === b.origin &&
      a.pathname === b.pathname &&
      a.search === b.search &&
      b.hash.length > 0
    );
  } catch {
    return false;
  }
}

export function getCachedControlledGroupId() {
  return cachedControlledGroupId;
}

/**
 * Query all Chrome tab groups titled "Antigravity".
 * @param {number} [windowId]
 * @returns {Promise<chrome.tabGroups.TabGroup[]>}
 */
export async function queryAntigravityGroups(windowId) {
  if (!chrome.tabGroups?.query) return [];
  try {
    const filter = { title: ANTIGRAVITY_GROUP_TITLE };
    if (typeof windowId === 'number') {
      filter.windowId = windowId;
    }
    const groups = await chrome.tabGroups.query(filter);
    if (groups.length > 0) {
      cachedControlledGroupId = groups[0].id;
    } else if (windowId === undefined) {
      cachedControlledGroupId = null;
    }
    return groups;
  } catch {
    return [];
  }
}

/**
 * Add a tab to the existing Antigravity tab group in its window, or create one.
 * @param {number} tabId
 * @param {number} windowId
 * @returns {Promise<number | null>}
 */
export async function ensureAntigravityGroup(tabId, windowId, options = {}) {
  if (!chrome.tabGroups?.query || !chrome.tabs?.group) return null;
  const collapsed = Boolean(options.collapsed);

  const existing = await queryAntigravityGroups(windowId);
  if (existing.length > 0) {
    const groupId = existing[0].id;
    await chrome.tabs.group({ tabIds: [tabId], groupId });
    if (collapsed && chrome.tabGroups?.update) {
      try {
        await chrome.tabGroups.update(groupId, { collapsed: true });
      } catch {
        // Ignore collapse failure if Chrome rejects collapsing an active tab's group
      }
    }
    cachedControlledGroupId = groupId;
    return groupId;
  }

  const groupId = await chrome.tabs.group({
    tabIds: [tabId],
    createProperties: { windowId },
  });

  await chrome.tabGroups.update(groupId, {
    title: ANTIGRAVITY_GROUP_TITLE,
    color: ANTIGRAVITY_GROUP_COLOR,
    ...(collapsed ? { collapsed: true } : {}),
  });
  cachedControlledGroupId = groupId;
  return groupId;
}

/**
 * Resolve a specific tab by ID or the active tab in the last-focused Chrome window.
 * Throws TAB_NOT_FOUND if no matching tab exists.
 * @param {number | undefined} tabId
 * @returns {Promise<chrome.tabs.Tab>}
 */
export async function resolveTargetTab(tabId) {
  bindTabCacheListenersOnce();

  if (typeof tabId === 'number') {
    if (
      cachedActiveTabEntry &&
      cachedActiveTabEntry.tab?.id === tabId &&
      cachedActiveTabEntry.queryFn === chrome?.tabs?.query &&
      Date.now() < cachedActiveTabEntry.expiresAt
    ) {
      return cachedActiveTabEntry.tab;
    }
    try {
      const tab = await chrome.tabs.get(tabId);
      if (!tab || tab.id === undefined) {
        throw codedError(ERROR_CODES.TAB_NOT_FOUND, `Tab ${tabId} was not found.`);
      }
      if (tab.active) {
        setCachedActiveTab(tab);
      }
      return tab;
    } catch (err) {
      if (err?.code === ERROR_CODES.TAB_NOT_FOUND) throw err;
      throw codedError(ERROR_CODES.TAB_NOT_FOUND, `Tab ${tabId} does not exist.`, { tabId });
    }
  }

  const now = Date.now();
  if (
    cachedActiveTabEntry &&
    cachedActiveTabEntry.queryFn === chrome?.tabs?.query &&
    now < cachedActiveTabEntry.expiresAt
  ) {
    return cachedActiveTabEntry.tab;
  }

  if (inFlightActiveTabPromise) {
    return inFlightActiveTabPromise;
  }

  inFlightActiveTabPromise = (async () => {
    // Prefer the active tab in the last focused normal window.
    let candidates = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!candidates.length) {
      candidates = await chrome.tabs.query({ active: true, currentWindow: true });
    }
    if (!candidates.length) {
      candidates = await chrome.tabs.query({ active: true });
    }

    // Prefer a non-restricted active tab if multiple windows returned active tabs.
    const preferred =
      candidates.find((t) => t.id !== undefined && !isRestrictedUrl(t.url || t.pendingUrl || '')) ||
      candidates.find((t) => t.id !== undefined);

    if (!preferred) {
      throw codedError(ERROR_CODES.TAB_NOT_FOUND, 'No active Google Chrome tab found.');
    }

    setCachedActiveTab(preferred);
    return preferred;
  })();

  try {
    return await inFlightActiveTabPromise;
  } finally {
    inFlightActiveTabPromise = null;
  }
}

/**
 * Best-effort summary of the current active tab for UI snapshots and `chrome_status`.
 * @returns {Promise<{ tabId: number, title: string, url: string } | null>}
 */
export async function getActiveTabSummary() {
  try {
    const tab = await resolveTargetTab(undefined);
    return {
      tabId: tab.id,
      title: tab.title || '',
      url: tab.url || tab.pendingUrl || '',
    };
  } catch {
    return null;
  }
}

/**
 * Implementation of `chrome_tabs_list`.
 * @param {{ windowId?: number, onlyGroup?: boolean }} [params]
 */
export async function listTabs(params = {}) {
  const queryInfo = {};
  if (typeof params.windowId === 'number') {
    queryInfo.windowId = params.windowId;
  }

  const [groups, rawTabs] = await Promise.all([
    queryAntigravityGroups(params.windowId),
    chrome.tabs.query(queryInfo),
  ]);
  const groupIdSet = new Set(groups.map((g) => g.id));

  let tabs = rawTabs
    .filter((tab) => tab.id !== undefined)
    .map((tab) => {
      const groupId = typeof tab.groupId === 'number' ? tab.groupId : -1;
      return {
        tabId: tab.id,
        windowId: tab.windowId,
        index: tab.index,
        title: tab.title || '',
        url: tab.url || tab.pendingUrl || '',
        active: Boolean(tab.active),
        pinned: Boolean(tab.pinned),
        groupId,
        inAntigravityGroup: groupIdSet.has(groupId),
        status: tab.status || 'complete',
        audible: Boolean(tab.audible),
        muted: Boolean(tab.mutedInfo?.muted),
      };
    });

  if (params.onlyGroup === true) {
    tabs = tabs.filter((t) => t.inAntigravityGroup);
  }

  return {
    tabs,
    antigravityGroupIds: [...groupIdSet],
  };
}

/**
 * Implementation of `chrome_tabs_create`.
 * @param {{ url?: string, active?: boolean, windowId?: number, inAntigravityGroup?: boolean }} [params]
 * @param {{ autoGroupTabs?: boolean }} [options]
 */
export async function createTab(params = {}, options = {}) {
  const targetUrl = typeof params.url === 'string' && params.url.trim() ? params.url.trim() : 'about:blank';
  const shouldCollapse =
    params.collapsed !== undefined
      ? Boolean(params.collapsed)
      : Boolean(options.collapseAntigravityGroup);

  const createProps = {
    url: targetUrl,
    active: params.active === undefined ? !shouldCollapse : Boolean(params.active),
  };
  if (typeof params.windowId === 'number') {
    createProps.windowId = params.windowId;
  }

  const tab = await chrome.tabs.create(createProps);
  if (!tab || tab.id === undefined) {
    throw codedError(ERROR_CODES.EXECUTION_ERROR, 'Failed to create new Chrome tab.');
  }

  const shouldGroup =
    params.inAntigravityGroup !== undefined
      ? Boolean(params.inAntigravityGroup)
      : options.autoGroupTabs !== false;

  let groupId = typeof tab.groupId === 'number' ? tab.groupId : -1;
  let inAntigravityGroup = false;

  if (shouldGroup && tab.windowId !== undefined) {
    try {
      const assigned = await ensureAntigravityGroup(tab.id, tab.windowId, {
        collapsed: shouldCollapse,
      });
      if (typeof assigned === 'number') {
        groupId = assigned;
        inAntigravityGroup = true;
      }
    } catch {
      // Grouping can fail in popup/app windows that do not support tab groups.
    }
  }

  if (tab.active) {
    setCachedActiveTab(tab);
  }
  return {
    tabId: tab.id,
    windowId: tab.windowId,
    url: tab.url || tab.pendingUrl || targetUrl,
    title: tab.title || '',
    groupId,
    inAntigravityGroup,
  };
}

/**
 * Implementation of `chrome_tabs_close`.
 * @param {{ tabId?: number, tabIds?: number[] }} [params]
 */
export async function closeTabs(params = {}) {
  const requested = [];
  if (typeof params.tabId === 'number') {
    requested.push(params.tabId);
  }
  if (Array.isArray(params.tabIds)) {
    for (const id of params.tabIds) {
      if (typeof id === 'number' && !requested.includes(id)) {
        requested.push(id);
      }
    }
  }

  if (requested.length === 0) {
    throw codedError(ERROR_CODES.INVALID_PARAMS, 'chrome_tabs_close requires tabId or tabIds.');
  }

  const lookups = await Promise.all(
    requested.map(async (id) => {
      try {
        const tab = await chrome.tabs.get(id);
        return tab && tab.id !== undefined ? tab.id : null;
      } catch {
        return null;
      }
    })
  );
  const existingIds = lookups.filter((id) => typeof id === 'number');

  if (existingIds.length === 0) {
    throw codedError(
      ERROR_CODES.TAB_NOT_FOUND,
      `None of the specified tab(s) exist: ${requested.join(', ')}`,
      { tabIds: requested }
    );
  }

  await chrome.tabs.remove(existingIds);
  if (cachedActiveTabEntry?.tab?.id !== undefined && existingIds.includes(cachedActiveTabEntry.tab.id)) {
    invalidateActiveTabCache();
  }
  return { closedTabIds: existingIds };
}

/**
 * Implementation of `chrome_tabs_focus`.
 * @param {{ tabId: number, focusWindow?: boolean }} params
 */
export async function focusTab(params) {
  const tab = await resolveTargetTab(params.tabId);
  const updated = await chrome.tabs.update(tab.id, { active: true });
  if (params.focusWindow !== false && updated.windowId !== undefined) {
    try {
      await chrome.windows.update(updated.windowId, { focused: true });
    } catch {
      // Non-fatal if OS/Chrome rejects window focus
    }
  }
  if (updated?.id !== undefined) {
    setCachedActiveTab(updated);
  } else {
    invalidateActiveTabCache();
  }
  return {
    tabId: updated.id,
    windowId: updated.windowId,
    title: updated.title || '',
    url: updated.url || updated.pendingUrl || '',
  };
}

/**
 * Wait until an already-created/navigating tab reaches `domcontentloaded` (or `complete`).
 * Used by `chrome_tabs_create({ readPage: true })` and `chrome_navigate({ waitUntil: 'none', readPage: true })`.
 * @param {number} tabId
 * @param {number} [timeoutMs]
 * @param {AbortSignal} [signal]
 * @returns {Promise<chrome.tabs.Tab>}
 */
export async function waitForTabDomReady(tabId, timeoutMs = DEFAULT_ACTION_TIMEOUT_MS, signal) {
  const initialTab = await resolveTargetTab(tabId);
  const initialUrl = initialTab.url || initialTab.pendingUrl || '';
  if (initialUrl.toLowerCase() === 'about:blank' && initialTab.status === 'complete') {
    return initialTab;
  }

  const isTabDomReady = async () => {
    const tab = await chrome.tabs.get(tabId);
    const url = tab.url || tab.pendingUrl || '';
    if (tab.status === 'complete' && (!tab.pendingUrl || tab.url)) {
      return tab;
    }
    if (url && url !== 'about:blank' && !isRestrictedUrl(url)) {
      try {
        const results = await chrome.scripting.executeScript({
          target: { tabId },
          func: () => document.readyState,
        });
        const readyState = results?.[0]?.result;
        if (readyState === 'interactive' || readyState === 'complete') {
          return tab;
        }
      } catch {
        // Document still committing or mid-swap
      }
    }
    return null;
  };

  const immediate = await isTabDomReady().catch(() => null);
  if (immediate) return immediate;

  let settled = false;
  let timer = null;
  let pollTimer = null;
  let polling = false;

  return new Promise((resolve, reject) => {
    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const finishOk = (tab) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(tab);
    };

    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onUpdated = (updatedTabId, changeInfo, tab) => {
      if (updatedTabId !== tabId) return;
      if (changeInfo.status === 'complete') {
        finishOk(tab);
      }
    };

    const onRemoved = (removedTabId) => {
      if (removedTabId !== tabId) return;
      finishErr(codedError(ERROR_CODES.NAVIGATION_FAILED, `Tab ${tabId} was closed while loading.`));
    };

    const onAbort = () => {
      finishErr(codedError(ERROR_CODES.PAUSED_BY_USER, 'Wait for page load cancelled.'));
    };

    if (signal?.aborted) {
      finishErr(codedError(ERROR_CODES.PAUSED_BY_USER, 'Wait for page load cancelled.'));
      return;
    }

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    timer = setTimeout(() => {
      finishErr(
        codedError(
          ERROR_CODES.TIMEOUT,
          `Timed out after ${timeoutMs}ms waiting for tab ${tabId} to reach domcontentloaded.`,
          { tabId, timeoutMs }
        )
      );
    }, timeoutMs);

    pollTimer = setInterval(async () => {
      if (settled || polling) return;
      polling = true;
      try {
        const readyTab = await isTabDomReady();
        if (readyTab) finishOk(readyTab);
      } catch {
        // Keep polling until ready or timeout
      } finally {
        polling = false;
      }
    }, 60);
  });
}

/**
 * Wait until a tab reaches `load` or `domcontentloaded` after triggering a navigation.
 * @param {number} tabId
 * @param {'load' | 'domcontentloaded'} waitUntil
 * @param {number} timeoutMs
 * @param {AbortSignal | undefined} signal
 * @param {() => Promise<void>} triggerFn
 */
async function executeAndWaitForNavigation(tabId, waitUntil, timeoutMs, signal, triggerFn) {
  let settled = false;
  let sawLoading = false;
  let triggerDone = false;
  let polling = false;
  let timer = null;
  let dclPollTimer = null;

  return new Promise((resolve, reject) => {
    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (dclPollTimer !== null) {
        clearInterval(dclPollTimer);
        dclPollTimer = null;
      }
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const finishOk = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onUpdated = (updatedTabId, changeInfo) => {
      if (updatedTabId !== tabId) return;
      if (changeInfo.status === 'loading') {
        sawLoading = true;
      }
      if (changeInfo.status === 'complete') {
        finishOk();
      }
    };

    const onRemoved = (removedTabId) => {
      if (removedTabId !== tabId) return;
      finishErr(codedError(ERROR_CODES.NAVIGATION_FAILED, `Tab ${tabId} was closed during navigation.`));
    };

    const onAbort = () => {
      finishErr(codedError(ERROR_CODES.PAUSED_BY_USER, 'Navigation cancelled.'));
    };

    if (signal?.aborted) {
      finishErr(codedError(ERROR_CODES.PAUSED_BY_USER, 'Navigation cancelled.'));
      return;
    }

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => {
      finishErr(
        codedError(
          ERROR_CODES.TIMEOUT,
          `Navigation timed out after ${timeoutMs}ms waiting for "${waitUntil}".`,
          { tabId, waitUntil, timeoutMs }
        )
      );
    }, timeoutMs);

    if (waitUntil === 'domcontentloaded') {
      const startedAt = Date.now();
      dclPollTimer = setInterval(async () => {
        if (settled || polling || !triggerDone) return;
        if (!sawLoading && Date.now() - startedAt < 80) return;
        polling = true;
        try {
          const tab = await chrome.tabs.get(tabId);
          if (tab.status === 'complete') {
            finishOk();
            return;
          }
          const currentUrl = tab.url || '';
          if (currentUrl && !isRestrictedUrl(currentUrl)) {
            const results = await chrome.scripting.executeScript({
              target: { tabId },
              func: () => document.readyState,
            });
            const readyState = results?.[0]?.result;
            if (readyState === 'interactive' || readyState === 'complete') {
              finishOk();
            }
          }
        } catch {
          // Document may be mid-swap during navigation; keep polling until ready or timeout.
        } finally {
          polling = false;
        }
      }, 60);
    }

    Promise.resolve()
      .then(triggerFn)
      .then(() => {
        triggerDone = true;
      })
      .catch((err) => {
        finishErr(
          err?.code
            ? err
            : codedError(
                ERROR_CODES.NAVIGATION_FAILED,
                `Navigation failed: ${err instanceof Error ? err.message : String(err)}`
              )
        );
      });
  });
}

/**
 * Implementation of `chrome_navigate`.
 * Defaults `waitUntil` to `'domcontentloaded'` for fast interactive automation.
 * @param {{
 *   tabId?: number,
 *   action?: 'url' | 'back' | 'forward' | 'reload',
 *   url?: string,
 *   waitUntil?: 'load' | 'domcontentloaded' | 'none',
 *   timeoutMs?: number,
 * }} params
 * @param {AbortSignal} [signal]
 * @param {chrome.tabs.Tab} [preResolvedTab]
 */
export async function navigateTab(params, signal, preResolvedTab) {
  const tab = preResolvedTab ?? (await resolveTargetTab(params.tabId));
  const action = params.action ?? (params.url ? 'url' : 'reload');
  const waitUntil = params.waitUntil ?? 'domcontentloaded';
  const timeoutMs = params.timeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS;

  const trigger = async () => {
    try {
      switch (action) {
        case 'url':
          await chrome.tabs.update(tab.id, { url: params.url });
          break;
        case 'back':
          await chrome.tabs.goBack(tab.id);
          break;
        case 'forward':
          await chrome.tabs.goForward(tab.id);
          break;
        case 'reload':
          await chrome.tabs.reload(tab.id);
          break;
        default:
          throw codedError(ERROR_CODES.INVALID_PARAMS, `Unsupported navigation action: ${action}`);
      }
    } catch (err) {
      if (err?.code) throw err;
      throw codedError(
        ERROR_CODES.NAVIGATION_FAILED,
        `Navigation (${action}) failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  };

  const skipWaitForHash =
    action === 'url' && isSameDocumentHashNav(tab.url || '', params.url || '');

  if (waitUntil === 'none' || skipWaitForHash) {
    await trigger();
  } else {
    await executeAndWaitForNavigation(tab.id, waitUntil, timeoutMs, signal, trigger);
  }

  let finalTab = tab;
  try {
    finalTab = await chrome.tabs.get(tab.id);
  } catch {
    // Use last known tab object if fetch fails transiently.
  }

  if (finalTab?.active) {
    setCachedActiveTab(finalTab);
  } else if (cachedActiveTabEntry?.tab?.id === finalTab?.id) {
    invalidateActiveTabCache();
  }

  return {
    tabId: finalTab.id,
    action,
    url: finalTab.url || finalTab.pendingUrl || params.url || '',
    title: finalTab.title || '',
    status: finalTab.status || 'complete',
  };
}

/**
 * Send a message directly to a tab (or specific iframe via `options.frameId`) content script
 * (1 IPC round-trip on healthy tabs). Only checks URL / injects `content/content-script.js`
 * and retries once if `chrome.tabs.sendMessage` fails with a missing-receiver error.
 *
 * @param {number} tabId
 * @param {Record<string, unknown>} message
 * @param {{ autoInject?: boolean, frameId?: number, frameUrl?: string }} [options]
 */
export async function sendToContentScript(tabId, message, options = {}) {
  const autoInject = options.autoInject !== false;
  const hasExplicitFrame = typeof options.frameId === 'number';
  const frameId = hasExplicitFrame ? options.frameId : 0;

  const invokeSend = () =>
    hasExplicitFrame
      ? chrome.tabs.sendMessage(tabId, message, { frameId })
      : chrome.tabs.sendMessage(tabId, message);

  // Fast path: send directly without prior chrome.tabs.get() or CS_PING round-trips.
  try {
    const response = await invokeSend();
    if (response && typeof response === 'object') {
      return response;
    }
    throw codedError(
      ERROR_CODES.EXECUTION_ERROR,
      `Empty response from content script for ${String(message?.type)}.`
    );
  } catch (err) {
    if (err?.code) throw err;
    const errMsg = err instanceof Error ? err.message : String(err || '');

    if (!MISSING_RECEIVER_RE.test(errMsg)) {
      throw codedError(
        ERROR_CODES.EXECUTION_ERROR,
        `Content script message (${String(message?.type)}) failed: ${errMsg}`,
        { tabId, frameId }
      );
    }

    // Missing receiver: verify target URL is not restricted before injecting.
    if (frameId > 0) {
      if (options.frameUrl && isRestrictedUrl(options.frameUrl)) {
        throw codedError(
          ERROR_CODES.RESTRICTED_URL,
          `Cannot inject content script into restricted iframe URL: ${options.frameUrl}`,
          { tabId, frameId, url: options.frameUrl }
        );
      }
    } else {
      const tab = await resolveTargetTab(tabId);
      const tabUrl = tab.url || tab.pendingUrl || '';
      if (isRestrictedUrl(tabUrl)) {
        throw codedError(
          ERROR_CODES.RESTRICTED_URL,
          `Cannot inject content script into restricted URL: ${tabUrl}`,
          { tabId, url: tabUrl }
        );
      }
    }

    if (!autoInject) {
      throw codedError(
        ERROR_CODES.EXECUTION_ERROR,
        `Content script is not active in tab ${tabId} (frame ${frameId}).`,
        { tabId, frameId }
      );
    }

    try {
      const target = frameId > 0 ? { tabId, frameIds: [frameId] } : { tabId };
      await chrome.scripting.executeScript({
        target,
        files: ['content/content-script.js'],
      });
    } catch (injectErr) {
      throw codedError(
        ERROR_CODES.EXECUTION_ERROR,
        `Failed to inject content script into tab ${tabId} (frame ${frameId}): ${injectErr instanceof Error ? injectErr.message : String(injectErr)}`,
        { tabId, frameId }
      );
    }

    try {
      const retryResponse = await invokeSend();
      if (!retryResponse || typeof retryResponse !== 'object') {
        throw codedError(
          ERROR_CODES.EXECUTION_ERROR,
          `Empty response from content script after injection for ${String(message?.type)}.`
        );
      }
      return retryResponse;
    } catch (retryErr) {
      if (retryErr?.code) throw retryErr;
      throw codedError(
        ERROR_CODES.EXECUTION_ERROR,
        `Content script failed to respond in tab ${tabId} (frame ${frameId}): ${retryErr instanceof Error ? retryErr.message : String(retryErr)}`,
        { tabId, frameId }
      );
    }
  }
}

/**
 * Best-effort message delivery to a tab's content script (for overlay/confirmation UI).
 * Defaults to top frame (`frameId: 0`) when `frameId` is provided or omitted, avoiding
 * duplicate overlays inside subframes. Never throws.
 *
 * @param {number | null | undefined} tabId
 * @param {Record<string, unknown>} message
 * @param {{ autoInject?: boolean, frameId?: number }} [options]
 */
export async function trySendToContentScript(tabId, message, options = {}) {
  if (typeof tabId !== 'number') return null;
  const hasExplicitFrame = typeof options.frameId === 'number';
  if (options.autoInject !== true) {
    try {
      const res = hasExplicitFrame
        ? await chrome.tabs.sendMessage(tabId, message, { frameId: options.frameId })
        : await chrome.tabs.sendMessage(tabId, message);
      return res && typeof res === 'object' ? res : null;
    } catch {
      return null;
    }
  }
  try {
    return await sendToContentScript(tabId, message, {
      autoInject: true,
      ...(hasExplicitFrame ? { frameId: options.frameId } : {}),
    });
  } catch {
    return null;
  }
}

// --- Multi-Frame Helpers (Iframes) ---

/**
 * Query `chrome.webNavigation.getAllFrames` for a tab and return accessible non-restricted subframes
 * plus a `Map<frameId, frame>` lookup for parent-chain offset calculation.
 * @param {number} tabId
 * @param {(url: string) => boolean} [isBlockedUrlFn]
 * @returns {Promise<{ subframes: Array<{ frameId: number, parentFrameId: number, url: string }>, frameById: Map<number, { frameId: number, parentFrameId: number, url: string }> }>}
 */
function getCachedSubframeEntry(tabId, isBlockedUrlFn) {
  bindTabCacheListenersOnce();
  const getAllFramesFn = chrome.webNavigation?.getAllFrames;
  if (!getAllFramesFn) return null;
  const cached = cachedSubframesByTab.get(tabId);
  if (
    cached &&
    cached.getAllFramesFn === getAllFramesFn &&
    cached.isBlockedUrlFn === isBlockedUrlFn &&
    Date.now() < cached.expiresAt
  ) {
    return cached;
  }
  return null;
}

export async function getAccessibleSubframes(tabId, isBlockedUrlFn) {
  bindTabCacheListenersOnce();
  const getAllFramesFn = chrome.webNavigation?.getAllFrames;
  if (!getAllFramesFn) {
    return { subframes: [], frameById: new Map(), populatedFrameIds: new Set() };
  }

  const cached = getCachedSubframeEntry(tabId, isBlockedUrlFn);
  if (cached) {
    return cached.result;
  }

  const frameById = new Map();
  const subframes = [];

  let allFrames = [];
  try {
    allFrames = (await getAllFramesFn({ tabId })) || [];
  } catch {
    return { subframes, frameById, populatedFrameIds: new Set() };
  }

  for (const frame of allFrames) {
    if (typeof frame?.frameId !== 'number') continue;
    const entry = {
      frameId: frame.frameId,
      parentFrameId: typeof frame.parentFrameId === 'number' ? frame.parentFrameId : -1,
      url: typeof frame.url === 'string' ? frame.url : '',
      errorOccurred: Boolean(frame.errorOccurred),
    };
    frameById.set(entry.frameId, entry);

    if (entry.frameId <= 0) continue;
    if (entry.errorOccurred) continue;
    if (!entry.url || isRestrictedUrl(entry.url)) continue;
    if (typeof isBlockedUrlFn === 'function' && isBlockedUrlFn(entry.url)) continue;
    subframes.push(entry);
  }

  const result = { subframes, frameById, populatedFrameIds: new Set() };
  cachedSubframesByTab.set(tabId, {
    result,
    expiresAt: Date.now() + SUBFRAME_CACHE_TTL_MS,
    getAllFramesFn,
    isBlockedUrlFn,
  });
  return result;
}

/**
 * Walk the iframe ancestor chain from `frameId` up to top frame (`0`), summing each parent's
 * reported `<iframe>` client offset via `CS_FRAME_OFFSET`. Never throws.
 * @param {number} tabId
 * @param {number} frameId
 * @param {Map<number, { frameId: number, parentFrameId: number, url: string }>} [frameById]
 * @returns {Promise<{ x: number, y: number }>}
 */
export async function getFrameViewportOffset(tabId, frameId, frameById) {
  if (!frameId || frameId <= 0) return { x: 0, y: 0 };

  let lookup = frameById;
  if (!lookup) {
    const info = await getAccessibleSubframes(tabId);
    lookup = info.frameById;
  }

  let totalX = 0;
  let totalY = 0;
  let currentId = frameId;
  const visited = new Set();

  while (currentId > 0 && !visited.has(currentId)) {
    visited.add(currentId);
    const frame = lookup.get(currentId);
    if (!frame || !frame.url) break;
    const parentId = frame.parentFrameId >= 0 ? frame.parentFrameId : 0;

    const res = await trySendToContentScript(
      tabId,
      { type: EXT_MSG_TYPES.CS_FRAME_OFFSET, frameUrl: frame.url },
      { frameId: parentId, autoInject: false }
    );
    if (res?.ok && res.data?.found) {
      totalX += Number(res.data.x) || 0;
      totalY += Number(res.data.y) || 0;
    }

    if (parentId === 0) break;
    currentId = parentId;
  }

  return { x: Math.round(totalX), y: Math.round(totalY) };
}

function translateRect(rect, offset) {
  if (!rect || (!offset.x && !offset.y)) return rect;
  return {
    x: rect.x + offset.x,
    y: rect.y + offset.y,
    width: rect.width,
    height: rect.height,
    cx: rect.cx + offset.x,
    cy: rect.cy + offset.y,
  };
}

function prefixTreeRefs(tree, frameId) {
  if (!tree || !frameId || frameId <= 0) return tree;
  return tree.replace(/\[(ref_\d+)\]/g, `[f${frameId}_$1]`);
}

/**
 * Resolve either a top-frame `ref_N` or a subframe `f<frameId>_ref_<N>` in `tabId`,
 * translating subframe coordinates into top-level viewport space.
 * @param {number} tabId
 * @param {string} ref
 * @param {{ scrollIntoView?: boolean, markForUpload?: boolean }} [options]
 */
export async function resolveRefInTab(tabId, ref, options = {}) {
  const { frameId, localRef } = parseFrameRef(ref);
  const res = await sendToContentScript(
    tabId,
    {
      type: EXT_MSG_TYPES.CS_RESOLVE_REF,
      ref: localRef,
      scrollIntoView: options.scrollIntoView !== false,
      markForUpload: Boolean(options.markForUpload),
    },
    frameId > 0 ? { frameId } : {}
  );

  if (!res.ok || !res.data) return res;

  if (frameId > 0) {
    const offset = await getFrameViewportOffset(tabId, frameId);
    const rect = translateRect(res.data.rect, offset);
    return {
      ok: true,
      data: {
        ...res.data,
        frameId,
        localRef,
        rect,
        cx: rect ? rect.cx : (res.data.cx || 0) + offset.x,
        cy: rect ? rect.cy : (res.data.cy || 0) + offset.y,
      },
    };
  }

  return {
    ok: true,
    data: {
      ...res.data,
      frameId: 0,
      localRef,
    },
  };
}

/**
 * Read page accessibility/DOM tree across top frame and (when `includeFrames !== false`)
 * accessible subframes, prefixing subframe refs as `f<frameId>_ref_<N>` and translating
 * coordinates into top-level viewport space.
 *
 * @param {number} tabId
 * @param {string} tabUrl
 * @param {string} tabTitle
 * @param {{
 *   filter?: 'interactive' | 'all',
 *   depth?: number,
 *   refId?: string,
 *   maxChars?: number,
 *   viewportOnly?: boolean,
 *   includeFrames?: boolean,
 *   includeShadowDom?: boolean,
 * }} params
 * @param {(url: string) => boolean} [isBlockedUrlFn]
 */
export async function readPageAcrossFrames(tabId, tabUrl, tabTitle, params = {}, isBlockedUrlFn) {
  const filter = params.filter ?? 'interactive';
  const depth = params.depth ?? 15;
  const maxChars = params.maxChars ?? 50_000;
  const viewportOnly = Boolean(params.viewportOnly);
  const includeFrames = params.includeFrames !== false;
  const includeShadowDom = params.includeShadowDom !== false;

  // If scoped to a specific subframe refId (`f12_ref_3`), route directly to that frame.
  if (params.refId) {
    const { frameId, localRef } = parseFrameRef(params.refId);
    const res = await sendToContentScript(
      tabId,
      {
        type: EXT_MSG_TYPES.CS_READ_PAGE,
        filter,
        depth,
        refId: localRef,
        maxChars,
        viewportOnly,
        includeShadowDom,
      },
      frameId > 0 ? { frameId } : {}
    );
    if (!res.ok) throw res.error;

    if (frameId > 0) {
      const offset = await getFrameViewportOffset(tabId, frameId);
      const elements = (res.data.elements || []).map((el) => ({
        ...el,
        ref: formatFrameRef(frameId, el.ref),
        frameId,
        rect: translateRect(el.rect, offset),
      }));
      return {
        tabId,
        url: tabUrl,
        title: tabTitle,
        ...res.data,
        tree: prefixTreeRefs(res.data.tree, frameId),
        elements,
      };
    }

    return {
      tabId,
      url: tabUrl,
      title: tabTitle,
      ...res.data,
    };
  }

  const topMsg = {
    type: EXT_MSG_TYPES.CS_READ_PAGE,
    filter,
    depth,
    maxChars,
    viewportOnly,
    includeShadowDom,
  };

  // Single-wave path when subframes are already cached: query top frame + subframes + known offsets concurrently!
  const cachedSubframeEntry = includeFrames ? getCachedSubframeEntry(tabId, isBlockedUrlFn) : null;
  let topRes;
  let subframeInfo;
  let frameResults;

  if (cachedSubframeEntry) {
    subframeInfo = cachedSubframeEntry.result;
    const { subframes, frameById, populatedFrameIds } = subframeInfo;
    const [topOutcome, subOutcomes] = await Promise.all([
      sendToContentScript(tabId, topMsg),
      Promise.allSettled(
        subframes.map(async (frame) => {
          const offsetPromise = populatedFrameIds?.has(frame.frameId)
            ? getFrameViewportOffset(tabId, frame.frameId, frameById)
            : null;
          const csRes = await sendToContentScript(
            tabId,
            {
              type: EXT_MSG_TYPES.CS_READ_PAGE,
              filter,
              depth,
              maxChars: Math.max(1000, Math.floor(maxChars / 2)),
              viewportOnly,
              includeShadowDom,
            },
            { frameId: frame.frameId, frameUrl: frame.url, autoInject: false }
          );
          if (!csRes?.ok || !csRes.data) return null;
          const offset = offsetPromise ? await offsetPromise : null;
          return { frame, data: csRes.data, offset };
        })
      ),
    ]);
    topRes = topOutcome;
    frameResults = subOutcomes;
  } else {
    const [topOutcome, discovered] = await Promise.all([
      sendToContentScript(tabId, topMsg),
      includeFrames
        ? getAccessibleSubframes(tabId, isBlockedUrlFn)
        : Promise.resolve({ subframes: [], frameById: new Map(), populatedFrameIds: new Set() }),
    ]);
    topRes = topOutcome;
    subframeInfo = discovered;
  }

  if (!topRes.ok) throw topRes.error;

  const merged = {
    tabId,
    url: tabUrl,
    title: tabTitle,
    viewport: topRes.data.viewport,
    totalElements: topRes.data.totalElements || 0,
    truncated: Boolean(topRes.data.truncated),
    tree: topRes.data.tree || '',
    elements: Array.isArray(topRes.data.elements) ? [...topRes.data.elements] : [],
  };

  if (!includeFrames || subframeInfo.subframes.length === 0) {
    return merged;
  }

  const { subframes, frameById, populatedFrameIds } = subframeInfo;
  if (!frameResults) {
    const remainingChars = Math.max(1000, maxChars - merged.tree.length);
    frameResults = await Promise.allSettled(
      subframes.map(async (frame) => {
        const csRes = await sendToContentScript(
          tabId,
          {
            type: EXT_MSG_TYPES.CS_READ_PAGE,
            filter,
            depth,
            maxChars: remainingChars,
            viewportOnly,
            includeShadowDom,
          },
          { frameId: frame.frameId, frameUrl: frame.url, autoInject: false }
        );
        if (!csRes?.ok || !csRes.data) return null;
        return { frame, data: csRes.data, offset: null };
      })
    );
  }

  // Defer parent-iframe offset queries only for newly populated subframes whose offset wasn't pre-fetched.
  const populatedFrames = [];
  const framesMeta = [];
  for (const settled of frameResults) {
    if (settled.status !== 'fulfilled' || !settled.value) continue;
    const { frame, data, offset } = settled.value;
    const subElements = Array.isArray(data.elements) ? data.elements : [];
    merged.totalElements += data.totalElements || subElements.length;
    if (data.truncated) merged.truncated = true;

    framesMeta.push({
      frameId: frame.frameId,
      url: frame.url,
      elementCount: subElements.length,
    });

    if (subElements.length > 0) {
      populatedFrameIds?.add(frame.frameId);
      populatedFrames.push({ frame, data, subElements, offset });
    }
  }

  if (populatedFrames.length > 0) {
    const missingOffsetIndices = [];
    const offsetPromises = [];
    for (let i = 0; i < populatedFrames.length; i++) {
      if (!populatedFrames[i].offset) {
        missingOffsetIndices.push(i);
        offsetPromises.push(getFrameViewportOffset(tabId, populatedFrames[i].frame.frameId, frameById));
      }
    }
    if (offsetPromises.length > 0) {
      const fetched = await Promise.all(offsetPromises);
      for (let j = 0; j < missingOffsetIndices.length; j++) {
        populatedFrames[missingOffsetIndices[j]].offset = fetched[j];
      }
    }

    for (let i = 0; i < populatedFrames.length; i++) {
      const { frame, data, subElements, offset } = populatedFrames[i];

      const prefixedElements = subElements.map((el) => ({
        ...el,
        ref: formatFrameRef(frame.frameId, el.ref),
        frameId: frame.frameId,
        frameUrl: frame.url,
        rect: translateRect(el.rect, offset),
      }));
      merged.elements.push(...prefixedElements);

      const prefixedTree = prefixTreeRefs(data.tree || '', frame.frameId);
      const header = `\n--- iframe [frameId=${frame.frameId}] ${frame.url} ---\n`;
      const candidate = `${merged.tree ? `${merged.tree}\n` : ''}${header.trimStart()}${prefixedTree}`;
      if (candidate.length <= maxChars) {
        merged.tree = candidate;
      } else {
        merged.truncated = true;
        const room = maxChars - merged.tree.length;
        if (room > header.length + 20) {
          merged.tree += `${header}${prefixedTree.slice(0, room - header.length)}`;
        }
      }
    }
  }

  if (framesMeta.length > 0) {
    merged.frames = framesMeta;
  }

  return merged;
}

/**
 * Find elements across top frame and (when `includeFrames !== false`) accessible subframes.
 *
 * @param {number} tabId
 * @param {string} tabUrl
 * @param {{
 *   query?: string,
 *   role?: string,
 *   selector?: string,
 *   visibleOnly?: boolean,
 *   limit?: number,
 *   includeFrames?: boolean,
 *   includeShadowDom?: boolean,
 * }} params
 * @param {(url: string) => boolean} [isBlockedUrlFn]
 */
export async function findAcrossFrames(tabId, tabUrl, params = {}, isBlockedUrlFn) {
  const limit = params.limit ?? 20;
  const includeFrames = params.includeFrames !== false;
  const includeShadowDom = params.includeShadowDom !== false;
  const msg = {
    type: EXT_MSG_TYPES.CS_FIND,
    query: params.query,
    role: params.role,
    selector: params.selector,
    visibleOnly: params.visibleOnly !== false,
    limit,
    includeShadowDom,
  };

  const [topRes, subframeInfo] = await Promise.all([
    sendToContentScript(tabId, msg),
    includeFrames ? getAccessibleSubframes(tabId, isBlockedUrlFn) : Promise.resolve({ subframes: [], frameById: new Map() }),
  ]);
  if (!topRes.ok) throw topRes.error;

  const matches = Array.isArray(topRes.data.matches) ? [...topRes.data.matches] : [];

  if (includeFrames && matches.length < limit && subframeInfo.subframes.length > 0) {
    const { subframes, frameById } = subframeInfo;
    const subResults = await Promise.allSettled(
      subframes.map(async (frame) => {
        const csRes = await sendToContentScript(tabId, msg, {
          frameId: frame.frameId,
          frameUrl: frame.url,
          autoInject: false,
        });
        if (!csRes?.ok || !csRes.data) return null;
        const subMatches = csRes.data.matches || [];
        return subMatches.length > 0 ? { frame, subMatches } : null;
      })
    );

    const matchedFrames = subResults
      .filter((s) => s.status === 'fulfilled' && s.value)
      .map((s) => /** @type {{ frame: any, subMatches: any[] }} */ (s.value));

    if (matchedFrames.length > 0) {
      const offsets = await Promise.all(
        matchedFrames.map(({ frame }) => getFrameViewportOffset(tabId, frame.frameId, frameById))
      );
      for (let i = 0; i < matchedFrames.length; i++) {
        const { frame, subMatches } = matchedFrames[i];
        const offset = offsets[i];
        for (const item of subMatches) {
          if (matches.length >= limit) break;
          matches.push({
            ...item,
            ref: formatFrameRef(frame.frameId, item.ref),
            frameId: frame.frameId,
            frameUrl: frame.url,
            rect: translateRect(item.rect, offset),
          });
        }
      }
    }
  }

  return {
    tabId,
    url: tabUrl,
    count: matches.length,
    matches: matches.slice(0, limit),
  };
}
