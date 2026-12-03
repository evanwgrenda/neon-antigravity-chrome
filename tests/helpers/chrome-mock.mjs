/**
 * Minimal, recordable `chrome.*` API mock for unit-testing MV3 background modules under Node.
 * Install BEFORE dynamically importing extension modules: `installChromeMock()`.
 */

function makeEvent() {
  const listeners = new Set();
  return {
    addListener(fn) {
      listeners.add(fn);
    },
    removeListener(fn) {
      listeners.delete(fn);
    },
    hasListener(fn) {
      return listeners.has(fn);
    },
    emit(...args) {
      for (const fn of [...listeners]) fn(...args);
    },
    get size() {
      return listeners.size;
    },
  };
}

const defaultTab = (tabId = 1) => ({ id: tabId, windowId: 1, url: 'https://example.com/', title: 'Example', active: true, width: 1280, height: 800 });

export function createChromeMock() {
  const calls = {
    storageSet: [],
    storageGet: [],
    tabsSendMessage: [], // { ts, tabId, message, options }
    tabsGet: [],
    tabsQuery: [],
    executeScript: [],
    captureVisibleTab: [],
    debuggerAttach: [],
    debuggerDetach: [],
    debuggerSend: [], // { ts, target, method, params }
    getAllFrames: [],
    downloadsSearch: [],
    historySearch: [],
    bookmarksSearch: [],
  };

  const store = new Map();
  const events = {
    debuggerEvent: makeEvent(),
    debuggerDetach: makeEvent(),
    downloadsChanged: makeEvent(),
    downloadsCreated: makeEvent(),
    tabsUpdated: makeEvent(),
    tabsRemoved: makeEvent(),
  };

  const defaults = () => ({
    sendMessage: () => ({ ok: true }),
    tabsGet: (tabId) => defaultTab(tabId),
    tabsQuery: () => [defaultTab(1)],
    executeScript: () => [{ result: undefined }],
    captureVisibleTab: () => 'data:image/jpeg;base64,QUJD',
    debuggerSend: () => ({}),
    getAllFrames: () => [{ frameId: 0, parentFrameId: -1, url: 'https://example.com/' }],
    downloadsSearch: () => [],
    historySearch: () => [],
    bookmarksSearch: () => [],
  });

  const handlers = defaults();
  let sendAttempt = 0;

  const chrome = {
    runtime: {
      id: 'a'.repeat(32),
      lastError: undefined,
      getURL: (p) => `chrome-extension://${'a'.repeat(32)}/${p}`,
      getManifest: () => ({ version: '0.1.0' }),
      onMessage: makeEvent(),
      onConnect: makeEvent(),
      onInstalled: makeEvent(),
      onStartup: makeEvent(),
    },
    storage: {
      local: {
        async get(keys) {
          calls.storageGet.push({ ts: Date.now(), keys });
          const list = Array.isArray(keys) ? keys : typeof keys === 'string' ? [keys] : [...store.keys()];
          const out = {};
          for (const k of list) {
            if (store.has(k)) out[k] = structuredClone(store.get(k));
          }
          return out;
        },
        async set(data) {
          calls.storageSet.push({ ts: Date.now(), keys: Object.keys(data), data: structuredClone(data) });
          for (const [k, v] of Object.entries(data)) store.set(k, structuredClone(v));
        },
        async remove(keys) {
          for (const k of Array.isArray(keys) ? keys : [keys]) store.delete(k);
        },
      },
    },
    tabs: {
      async sendMessage(tabId, message, options) {
        sendAttempt += 1;
        calls.tabsSendMessage.push({ ts: Date.now(), tabId, message, options });
        return handlers.sendMessage(tabId, message, sendAttempt, options);
      },
      async get(tabId) {
        calls.tabsGet.push({ ts: Date.now(), tabId });
        return handlers.tabsGet(tabId);
      },
      async query(q) {
        calls.tabsQuery.push({ ts: Date.now(), q });
        return handlers.tabsQuery(q);
      },
      async captureVisibleTab(windowId, opts) {
        calls.captureVisibleTab.push({ ts: Date.now(), windowId, opts });
        return handlers.captureVisibleTab(windowId, opts);
      },
      onActivated: makeEvent(),
      onUpdated: events.tabsUpdated,
      onRemoved: events.tabsRemoved,
    },
    scripting: {
      async executeScript(details) {
        calls.executeScript.push({ ts: Date.now(), details });
        return handlers.executeScript(details);
      },
    },
    webNavigation: {
      async getAllFrames(details) {
        calls.getAllFrames.push({ ts: Date.now(), details });
        return handlers.getAllFrames(details);
      },
    },
    downloads: {
      async search(query) {
        calls.downloadsSearch.push({ ts: Date.now(), query });
        return handlers.downloadsSearch(query);
      },
      onChanged: events.downloadsChanged,
      onCreated: events.downloadsCreated,
    },
    history: {
      async search(query) {
        calls.historySearch.push({ ts: Date.now(), query });
        return handlers.historySearch(query);
      },
    },
    bookmarks: {
      async search(query) {
        calls.bookmarksSearch.push({ ts: Date.now(), query });
        return handlers.bookmarksSearch(query);
      },
    },
    debugger: {
      async attach(target, version) {
        calls.debuggerAttach.push({ ts: Date.now(), target, version });
      },
      async detach(target) {
        calls.debuggerDetach.push({ ts: Date.now(), target });
      },
      async sendCommand(target, method, params) {
        calls.debuggerSend.push({ ts: Date.now(), target, method, params });
        return handlers.debuggerSend(target, method, params);
      },
      onEvent: events.debuggerEvent,
      onDetach: events.debuggerDetach,
    },
    tabGroups: { async query() { return []; }, async update() { return {}; } },
    windows: { async get() { return { id: 1, focused: true }; }, async update() { return {}; } },
    alarms: { create() {}, onAlarm: makeEvent() },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {}, async setBadgeTextColor() {} },
  };

  function reset() {
    for (const k of Object.keys(calls)) calls[k].length = 0;
    store.clear();
    sendAttempt = 0;
    Object.assign(handlers, defaults());
  }

  return { chrome, calls, handlers, store, events, reset };
}

export function installChromeMock() {
  const mock = createChromeMock();
  globalThis.chrome = mock.chrome;
  return mock;
}
