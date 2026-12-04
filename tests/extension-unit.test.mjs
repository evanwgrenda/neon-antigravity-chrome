import test from 'node:test';
import assert from 'node:assert/strict';

import { EXT_MSG_TYPES, ERROR_CODES, TOOL_NAMES } from '../shared/protocol.mjs';
import { installChromeMock } from './helpers/chrome-mock.mjs';

// The chrome mock must exist before the extension modules are evaluated.
const mock = installChromeMock();
const { sendToContentScript } = await import('../extension/background/tabs.mjs');
const { SafetyManager } = await import('../extension/background/safety.mjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MISSING_RECEIVER = 'Could not establish connection. Receiving end does not exist.';

test('sendToContentScript: healthy tab uses a single direct sendMessage (no cs_ping, no tabs.get, no injection)', async () => {
  mock.reset();
  mock.handlers.sendMessage = (_tabId, message) => ({ ok: true, data: { echoed: message.type } });

  const msg = { type: EXT_MSG_TYPES.CS_READ_PAGE, filter: 'interactive' };
  const res = await sendToContentScript(42, msg);

  assert.deepEqual(res, { ok: true, data: { echoed: EXT_MSG_TYPES.CS_READ_PAGE } });
  assert.equal(mock.calls.tabsSendMessage.length, 1, 'exactly one IPC round-trip on the fast path');
  assert.equal(mock.calls.tabsSendMessage[0].tabId, 42);
  assert.equal(mock.calls.tabsSendMessage[0].message.type, EXT_MSG_TYPES.CS_READ_PAGE);
  assert.equal(
    mock.calls.tabsSendMessage.some((c) => c.message?.type === EXT_MSG_TYPES.CS_PING),
    false,
    'must not ping before every message'
  );
  assert.equal(mock.calls.tabsGet.length, 0, 'must not call chrome.tabs.get on the fast path');
  assert.equal(mock.calls.executeScript.length, 0, 'must not inject on the fast path');
});

test('sendToContentScript: missing receiver lazily injects content-script.js once and retries the original message', async () => {
  mock.reset();
  mock.handlers.sendMessage = (_tabId, message, attempt) => {
    if (attempt === 1) throw new Error(MISSING_RECEIVER);
    return { ok: true, data: { retried: message.type } };
  };

  const msg = { type: EXT_MSG_TYPES.CS_FIND, query: 'Sign in' };
  const res = await sendToContentScript(7, msg);

  assert.deepEqual(res, { ok: true, data: { retried: EXT_MSG_TYPES.CS_FIND } });
  assert.equal(mock.calls.executeScript.length, 1, 'inject exactly once');
  assert.deepEqual(mock.calls.executeScript[0].details.target, { tabId: 7 });
  assert.deepEqual(mock.calls.executeScript[0].details.files, ['content/content-script.js']);
  const nonPing = mock.calls.tabsSendMessage.filter((c) => c.message?.type !== EXT_MSG_TYPES.CS_PING);
  assert.equal(nonPing.length, 2, 'original message sent, then retried once after injection');
  assert.equal(nonPing[1].message.type, EXT_MSG_TYPES.CS_FIND);
});

test('sendToContentScript: missing receiver on a restricted URL fails with RESTRICTED_URL and never injects', async () => {
  mock.reset();
  mock.handlers.sendMessage = () => {
    throw new Error(MISSING_RECEIVER);
  };
  mock.handlers.tabsGet = (tabId) => ({ id: tabId, windowId: 1, url: 'chrome://settings/', title: 'Settings' });

  await assert.rejects(sendToContentScript(9, { type: EXT_MSG_TYPES.CS_READ_PAGE }), (err) => {
    assert.equal(err.code, ERROR_CODES.RESTRICTED_URL);
    return true;
  });
  assert.equal(mock.calls.executeScript.length, 0);
});

test('sendToContentScript: non-receiver errors surface without injection; autoInject:false never injects', async () => {
  mock.reset();
  mock.handlers.sendMessage = () => {
    throw new Error('The message port closed before a response was received.');
  };
  await assert.rejects(sendToContentScript(3, { type: EXT_MSG_TYPES.CS_READ_PAGE }), (err) => {
    assert.equal(err.code, ERROR_CODES.EXECUTION_ERROR);
    return true;
  });
  assert.equal(mock.calls.executeScript.length, 0);

  mock.reset();
  mock.handlers.sendMessage = () => {
    throw new Error(MISSING_RECEIVER);
  };
  await assert.rejects(sendToContentScript(3, { type: EXT_MSG_TYPES.CS_READ_PAGE }, { autoInject: false }));
  assert.equal(mock.calls.executeScript.length, 0);
});

test('SafetyManager: actionLog persistence is debounced/coalesced; paused, blocklist, and settings persist immediately', async () => {
  mock.reset();
  const safety = new SafetyManager({});
  await safety.init();
  mock.calls.storageSet.length = 0;

  const actionLogWrites = () => mock.calls.storageSet.filter((c) => c.keys.includes('actionLog'));

  // Burst of 8 rapid tool calls -> no per-call writes
  for (let i = 0; i < 8; i++) {
    safety.recordAction({ action: TOOL_NAMES.CLICK, tabId: 1, domain: 'example.com', summary: `click ${i}`, durationMs: 5, ok: true, params: { ref: `ref_${i}` } });
  }
  assert.equal(safety.actionLog.length, 8, 'in-memory log updates synchronously');
  await sleep(50);
  assert.ok(actionLogWrites().length <= 1, `expected burst to be coalesced, saw ${actionLogWrites().length} actionLog writes within 50ms`);

  // After the debounce window, exactly one trailing write holding all 8 entries
  await sleep(1200);
  const writes = actionLogWrites();
  assert.ok(writes.length >= 1 && writes.length <= 2, `expected 1 coalesced trailing write (max 2 incl. leading), got ${writes.length}`);
  const last = writes[writes.length - 1].data.actionLog;
  assert.equal(last.length, 8, 'trailing write must contain the full coalesced log');
  assert.equal(last[0].summary, 'click 7', 'log stays newest-first');

  // Paused state persists immediately (security-critical kill switch must survive SW restarts)
  mock.calls.storageSet.length = 0;
  await safety.setPaused(true);
  assert.ok(mock.calls.storageSet.some((c) => c.keys.includes('paused') && c.data.paused === true), 'paused must persist immediately');

  // Blocklist persists immediately
  mock.calls.storageSet.length = 0;
  await safety.blockDomain('*.bank.com');
  assert.ok(mock.calls.storageSet.some((c) => c.keys.includes('blockedDomains')), 'blockedDomains must persist immediately');

  // Settings persist immediately
  mock.calls.storageSet.length = 0;
  await safety.updateSettings({ confirmSensitive: true });
  assert.ok(mock.calls.storageSet.some((c) => c.keys.includes('settings')), 'settings must persist immediately');

  // clearActionLog persists immediately (user intent)
  mock.calls.storageSet.length = 0;
  await safety.clearActionLog();
  assert.ok(mock.calls.storageSet.some((c) => c.keys.includes('actionLog') && c.data.actionLog.length === 0));
  await sleep(700); // let any pending debounce timer drain so the test process can exit cleanly
});

test('SafetyManager.checkPreFlight: pause, restricted URL, and blocklist gates', async () => {
  mock.reset();
  const safety = new SafetyManager({});
  await safety.init();

  // chrome_status is never gated
  assert.equal(safety.checkPreFlight({ action: TOOL_NAMES.STATUS }).allowed, true);

  // Normal page allowed
  assert.equal(safety.checkPreFlight({ action: TOOL_NAMES.CLICK, tabUrl: 'https://example.com/', requiresTab: true }).allowed, true);

  // Restricted URL
  const r = safety.checkPreFlight({ action: TOOL_NAMES.READ_PAGE, tabUrl: 'chrome://extensions/', requiresTab: true });
  assert.equal(r.allowed, false);
  assert.equal(r.error.code, ERROR_CODES.RESTRICTED_URL);

  // Restricted navigation target
  const rn = safety.checkPreFlight({ action: TOOL_NAMES.NAVIGATE, tabUrl: 'https://example.com/', targetUrl: 'chrome://settings', requiresTab: true });
  assert.equal(rn.allowed, false);
  assert.equal(rn.error.code, ERROR_CODES.RESTRICTED_URL);

  // Blocklist on current tab and on navigation target
  await safety.blockDomain('*.bank.com');
  const b1 = safety.checkPreFlight({ action: TOOL_NAMES.GET_PAGE_TEXT, tabUrl: 'https://login.bank.com/', requiresTab: true });
  assert.equal(b1.allowed, false);
  assert.equal(b1.error.code, ERROR_CODES.DOMAIN_BLOCKED);
  const b2 = safety.checkPreFlight({ action: TOOL_NAMES.TABS_CREATE, targetUrl: 'https://bank.com/', requiresTab: false });
  assert.equal(b2.allowed, false);
  assert.equal(b2.error.code, ERROR_CODES.DOMAIN_BLOCKED);

  // Pause beats everything else
  await safety.setPaused(true);
  const p = safety.checkPreFlight({ action: TOOL_NAMES.CLICK, tabUrl: 'https://example.com/', requiresTab: true });
  assert.equal(p.allowed, false);
  assert.equal(p.error.code, ERROR_CODES.PAUSED_BY_USER);
  await sleep(700);
});

test('SafetyManager: Lend-a-Tab mode (TAB_NOT_LENT) and Human Handoff queue', async () => {
  mock.reset();
  const handoffEvents = [];
  const safety = new SafetyManager({
    onHandoffRequested: (info) => handoffEvents.push({ type: 'req', ...info }),
    onHandoffResolved: (info) => handoffEvents.push({ type: 'res', ...info }),
  });
  await safety.init();

  // Enable Lend-a-Tab only mode
  await safety.updateSettings({ lendOnly: true, collapseAntigravityGroup: true });
  assert.equal(safety.settings.lendOnly, true);
  assert.equal(safety.settings.collapseAntigravityGroup, true);

  const blocked = safety.checkPreFlight({
    action: 'chrome_click',
    tabId: 42,
    tabUrl: 'https://example.com',
    requiresTab: true,
  });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.error.code, 'TAB_NOT_LENT');

  // Lending tab 42 allows automation
  safety.lendTab(42);
  assert.equal(safety.isTabLent(42), true);
  const allowed = safety.checkPreFlight({
    action: 'chrome_click',
    tabId: 42,
    tabUrl: 'https://example.com',
    requiresTab: true,
  });
  assert.equal(allowed.allowed, true);

  // Revoking tab 42 blocks again
  safety.unlendTab(42);
  assert.equal(safety.isTabLent(42), false);

  // Human handoff request & resolution
  const p = safety.requestHandoff({
    requestId: 'ho_1',
    tabId: 42,
    reason: '2fa',
    message: 'Complete 2FA',
    domain: 'example.com',
    timeoutMs: 30000,
  });
  assert.equal(safety.getPendingHandoffs().length, 1);
  assert.equal(handoffEvents[0].type, 'req');

  safety.resolveHandoff('ho_1', { resumed: true });
  const outcome = await p;
  assert.equal(outcome.resumed, true);
  assert.equal(safety.getPendingHandoffs().length, 0);
  assert.equal(handoffEvents[1].type, 'res');
  assert.equal(handoffEvents[1].resumed, true);
});
