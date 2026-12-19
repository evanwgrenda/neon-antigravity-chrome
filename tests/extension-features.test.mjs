import test from 'node:test';
import assert from 'node:assert/strict';

import { EXT_MSG_TYPES, ERROR_CODES, TOOL_NAMES, findBlockedDomainMatch } from '../shared/protocol.mjs';
import { installChromeMock } from './helpers/chrome-mock.mjs';

const mock = installChromeMock();

const {
  readPageAcrossFrames,
  findAcrossFrames,
  resolveRefInTab,
} = await import('../extension/background/tabs.mjs');
const {
  initCdpListeners,
  setCdpEventHooks,
  getPendingDialog,
  ensureAttached,
  detachAll,
  cdpDrag,
  cdpSetFileInputFiles,
  cdpHandleDialog,
  cdpEmulate,
  readNetwork,
  EMULATION_PRESETS,
} = await import('../extension/background/cdp.mjs');
const { handleDownloads, searchHistory, searchBookmarks } = await import('../extension/background/browser-data.mjs');
const { captureTabScreenshot } = await import('../extension/background/screenshot.mjs');
const { ReplayRecorder, escapeHtml } = await import('../extension/background/replay.mjs');
const { SafetyManager } = await import('../extension/background/safety.mjs');

initCdpListeners();

test('iframes: multi-frame readPage/find aggregation skips restricted, blocked, and dead subframes; resolveRefInTab translates offsets', async () => {
  mock.reset();
  const blocked = ['ads.tracker.com'];
  const isBlocked = (url) => Boolean(findBlockedDomainMatch(url, blocked));

  mock.handlers.getAllFrames = () => [
    { frameId: 0, parentFrameId: -1, url: 'https://app.example.com/' },
    { frameId: 5, parentFrameId: 0, url: 'https://widget.example.com/embed' },
    { frameId: 6, parentFrameId: 0, url: 'https://ads.tracker.com/pixel' }, // user-blocked
    { frameId: 7, parentFrameId: 0, url: 'chrome://blank' }, // restricted
    { frameId: 8, parentFrameId: 0, url: 'https://dead.example.com/frame' }, // unreachable
  ];

  mock.handlers.sendMessage = (_tabId, msg, _attempt, opts) => {
    const fid = opts?.frameId ?? 0;
    if (msg.type === EXT_MSG_TYPES.CS_READ_PAGE) {
      if (fid === 0) {
        return {
          ok: true,
          data: {
            viewport: { width: 1280, height: 800, scrollX: 0, scrollY: 0, devicePixelRatio: 2 },
            totalElements: 1,
            truncated: false,
            tree: '[ref_1] button "Top"',
            elements: [{ ref: 'ref_1', role: 'button', name: 'Top', rect: { x: 10, y: 10, width: 60, height: 30, cx: 40, cy: 25 } }],
          },
        };
      }
      if (fid === 5) {
        return {
          ok: true,
          data: {
            totalElements: 1,
            truncated: false,
            tree: '[ref_1] button "Inside Frame"',
            elements: [{ ref: 'ref_1', role: 'button', name: 'Inside Frame', rect: { x: 20, y: 30, width: 80, height: 24, cx: 60, cy: 42 } }],
          },
        };
      }
      if (fid === 8) {
        throw new Error('Could not establish connection. Receiving end does not exist.');
      }
    }
    if (msg.type === EXT_MSG_TYPES.CS_FIND) {
      if (fid === 0) return { ok: true, data: { count: 1, matches: [{ ref: 'ref_2', name: 'Match Top' }] } };
      if (fid === 5) return { ok: true, data: { count: 1, matches: [{ ref: 'ref_3', name: 'Match Frame' }] } };
      throw new Error('Receiving end does not exist');
    }
    if (msg.type === EXT_MSG_TYPES.CS_RESOLVE_REF && fid === 5) {
      assert.equal(msg.ref, 'ref_3', 'subframe receives localRef without f5_ prefix');
      return {
        ok: true,
        data: { cx: 50, cy: 40, rect: { x: 20, y: 20, width: 60, height: 40, cx: 50, cy: 40 }, tag: 'button', role: 'button', name: 'Save' },
      };
    }
    if (msg.type === EXT_MSG_TYPES.CS_FRAME_OFFSET && fid === 0) {
      return { ok: true, data: { found: true, x: 100, y: 200 } };
    }
    return { ok: true, data: {} };
  };

  // readPageAcrossFrames merges top frame + frame 5, skipping blocked (6), restricted (7), dead (8)
  const page = await readPageAcrossFrames(1, 'https://app.example.com/', 'App', { includeFrames: true }, isBlocked);
  assert.equal(page.elements.length, 2);
  assert.equal(page.elements[0].ref, 'ref_1');
  assert.equal(page.elements[1].ref, 'f5_ref_1');
  assert.equal(page.elements[1].frameId, 5);
  assert.ok(page.tree.includes('f5_ref_1'));

  // findAcrossFrames prefixes subframe match refs
  const found = await findAcrossFrames(1, 'https://app.example.com/', { query: 'Match', includeFrames: true }, isBlocked);
  assert.equal(found.count, 2);
  assert.deepEqual(found.matches.map((m) => m.ref), ['ref_2', 'f5_ref_3']);

  // resolveRefInTab translates subframe coordinates by parent iframe offset (100, 200)
  const resolved = await resolveRefInTab(1, 'f5_ref_3', { scrollIntoView: true });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.data.cx, 150);
  assert.equal(resolved.data.cy, 240);
  assert.equal(resolved.data.rect.x, 120);
  assert.equal(resolved.data.rect.y, 220);
});

test('browser-data: chrome_downloads (list & wait), chrome_history_search, chrome_bookmarks_search', async () => {
  mock.reset();
  mock.handlers.downloadsSearch = (q) => {
    if (q.id === 99) {
      return [{ id: 99, filename: '/Users/me/Downloads/report.pdf', url: 'https://a.test/report.pdf', state: 'complete', bytesReceived: 1024, totalBytes: 1024, mime: 'application/pdf', startTime: new Date().toISOString() }];
    }
    if (q.state === 'in_progress') return [];
    return [
      { id: 1, filename: '/Users/me/Downloads/a.csv', url: 'https://a.test/a.csv', state: 'complete', bytesReceived: 50, totalBytes: 50, mime: 'text/csv', startTime: '2026-12-01T00:00:00Z' },
    ];
  };

  // downloads list
  const listed = await handleDownloads({ action: 'list', query: 'a.csv', limit: 10 });
  assert.equal(listed.action, 'list');
  assert.equal(listed.count, 1);
  assert.equal(listed.downloads[0].id, 1);

  // downloads wait: resolves when onChanged fires 'complete'
  const waitPromise = handleDownloads({ action: 'wait', query: 'report', timeoutMs: 2000 });
  await new Promise((r) => setTimeout(r, 20));
  mock.events.downloadsChanged.emit({ id: 99, state: { current: 'complete' } });
  const waited = await waitPromise;
  assert.equal(waited.action, 'wait');
  assert.equal(waited.download.id, 99);
  assert.equal(waited.download.state, 'complete');

  // history search
  mock.handlers.historySearch = () => [{ id: '10', url: 'https://github.com', title: 'GitHub', lastVisitTime: 1700000000000, visitCount: 5, typedCount: 2 }];
  const hist = await searchHistory({ query: 'github', maxResults: 5 });
  assert.equal(hist.count, 1);
  assert.equal(hist.items[0].url, 'https://github.com');

  // bookmarks search
  mock.handlers.bookmarksSearch = () => [{ id: '20', title: 'MDN Docs', url: 'https://developer.mozilla.org', parentId: '1', dateAdded: 1700000000000 }];
  const bm = await searchBookmarks({ query: 'MDN', maxResults: 5 });
  assert.equal(bm.count, 1);
  assert.equal(bm.items[0].title, 'MDN Docs');
});

test('CDP dialogs: Page.javascriptDialogOpening/Closed tracking, cdpHandleDialog, and sensitivity gate', async () => {
  mock.reset();
  await detachAll();
  const dialogChanges = [];
  setCdpEventHooks({ onDialogChange: (tabId, dlg) => dialogChanges.push({ tabId, dlg }) });

  // Attach tab 21 so CDP session exists, then simulate dialog opening event
  await ensureAttached(21);
  mock.events.debuggerEvent.emit({ tabId: 21 }, 'Page.javascriptDialogOpening', {
    type: 'confirm',
    message: 'Delete project?',
    url: 'https://app.example.com/',
    defaultPrompt: '',
    hasBrowserHandler: true,
  });

  const pending = getPendingDialog(21);
  assert.equal(pending?.type, 'confirm');
  assert.equal(pending?.message, 'Delete project?');
  assert.equal(dialogChanges.length, 1);

  const handled = await cdpHandleDialog(21, { accept: true, promptText: 'yes' });
  assert.equal(handled.handled, true);
  assert.equal(handled.accept, true);
  assert.equal(handled.dialog?.type, 'confirm');
  const cmd = mock.calls.debuggerSend.find((c) => c.method === 'Page.handleJavaScriptDialog');
  assert.ok(cmd, 'must invoke Page.handleJavaScriptDialog');
  assert.equal(cmd.params.accept, true);
  assert.equal(cmd.params.promptText, 'yes');

  // Dialog closed event clears pendingDialog
  mock.events.debuggerEvent.emit({ tabId: 21 }, 'Page.javascriptDialogClosed', { result: true });
  assert.equal(getPendingDialog(21), null);

  // Safety gate: accepting a dialog is sensitive when confirmSensitive=true; dismissing is not
  const safety = new SafetyManager({});
  await safety.init();
  await safety.updateSettings({ confirmSensitive: true });
  assert.equal(safety.evaluateSensitivity({ action: TOOL_NAMES.HANDLE_DIALOG, params: { accept: true }, tabUrl: 'https://example.com' }).required, true);
  assert.equal(safety.evaluateSensitivity({ action: TOOL_NAMES.HANDLE_DIALOG, params: { accept: false }, tabUrl: 'https://example.com' }).required, false);

  await detachAll();
});

test('CDP emulation: mobile/tablet/desktop presets, colorScheme, and reset', async () => {
  mock.reset();
  await detachAll();

  const mob = await cdpEmulate(31, { preset: 'mobile', colorScheme: 'dark' });
  assert.equal(mob.width, EMULATION_PRESETS.mobile.width);
  assert.equal(mob.height, EMULATION_PRESETS.mobile.height);
  assert.equal(mob.mobile, true);
  assert.equal(mob.colorScheme, 'dark');

  const metricsCmd = mock.calls.debuggerSend.find((c) => c.method === 'Emulation.setDeviceMetricsOverride');
  assert.equal(metricsCmd.params.width, 390);
  assert.equal(metricsCmd.params.height, 844);
  assert.equal(metricsCmd.params.deviceScaleFactor, 3);
  const mediaCmd = mock.calls.debuggerSend.find((c) => c.method === 'Emulation.setEmulatedMedia');
  assert.deepEqual(mediaCmd.params.features, [{ name: 'prefers-color-scheme', value: 'dark' }]);

  mock.calls.debuggerSend.length = 0;
  const reset = await cdpEmulate(31, { preset: 'reset' });
  assert.equal(reset.reset, true);
  assert.ok(mock.calls.debuggerSend.some((c) => c.method === 'Emulation.clearDeviceMetricsOverride'));
  assert.ok(mock.calls.debuggerSend.some((c) => c.method === 'Emulation.setEmulatedMedia' && c.params.features.length === 0));

  await detachAll();
});

test('CDP drag interpolation and file upload (DOM.setFileInputFiles + safety sensitivity gate)', async () => {
  mock.reset();
  await detachAll();

  // Drag with 4 interpolated steps, 0ms delay for fast unit test
  const dragRes = await cdpDrag(41, { fromX: 0, fromY: 0, toX: 100, toY: 200, steps: 4, button: 'left', stepDelayMs: 0 });
  assert.equal(dragRes.steps, 4);
  const mouseEvents = mock.calls.debuggerSend.filter((c) => c.method === 'Input.dispatchMouseEvent').map((c) => c.params);
  assert.equal(mouseEvents[0].type, 'mouseMoved');
  assert.equal(mouseEvents[1].type, 'mousePressed');
  const moves = mouseEvents.slice(2, -1);
  assert.equal(moves.length, 4);
  assert.deepEqual(moves.map((m) => [m.x, m.y]), [[25, 50], [50, 100], [75, 150], [100, 200]]);
  assert.equal(mouseEvents[mouseEvents.length - 1].type, 'mouseReleased');

  // File upload via DOM.setFileInputFiles + Runtime.releaseObject cleanup
  mock.calls.debuggerSend.length = 0;
  mock.handlers.debuggerSend = (_target, method) => {
    if (method === 'Runtime.evaluate') return { result: { objectId: 'obj_file_1', type: 'object' } };
    if (method === 'DOM.describeNode') return { node: { backendNodeId: 777 } };
    return {};
  };
  const upRes = await cdpSetFileInputFiles(41, { selector: 'input[type="file"]', files: ['/tmp/doc.pdf'] });
  assert.equal(upRes.fileCount, 1);
  const setFiles = mock.calls.debuggerSend.find((c) => c.method === 'DOM.setFileInputFiles');
  assert.deepEqual(setFiles.params, { files: ['/tmp/doc.pdf'], backendNodeId: 777 });
  assert.ok(mock.calls.debuggerSend.some((c) => c.method === 'Runtime.releaseObject' && c.params.objectId === 'obj_file_1'));

  // Safety gate: chrome_upload_file is ALWAYS sensitive when confirmSensitive=true
  const safety = new SafetyManager({});
  await safety.init();
  await safety.updateSettings({ confirmSensitive: true });
  const sens = safety.evaluateSensitivity({
    action: TOOL_NAMES.UPLOAD_FILE,
    params: { ref: 'ref_1', files: ['/tmp/doc.pdf'] },
    tabUrl: 'https://example.com',
  });
  assert.equal(sens.required, true);

  await detachAll();
});

test('screenshot: annotate:true guarantees CS_ANNOTATE_HIDE even when capture throws; ref crop clamps to viewport', async () => {
  mock.reset();
  await detachAll();

  const tab = { id: 51, windowId: 1, url: 'https://example.com/', title: 'Test', active: true, width: 1000, height: 600 };

  // 1. Annotate happy path
  mock.handlers.sendMessage = (_tabId, msg) => {
    if (msg.type === EXT_MSG_TYPES.CS_ANNOTATE_SHOW) {
      return { ok: true, data: { annotations: [{ ref: 'ref_1', role: 'button', name: 'Go', rect: { x: 10, y: 20, width: 40, height: 20 } }] } };
    }
    return { ok: true };
  };
  const annRes = await captureTabScreenshot(tab, { annotate: true });
  assert.equal(annRes.annotations.length, 1);
  assert.equal(annRes.mimeType, 'image/jpeg');
  assert.ok(mock.calls.tabsSendMessage.some((c) => c.message.type === EXT_MSG_TYPES.CS_ANNOTATE_HIDE), 'CS_ANNOTATE_HIDE must run after capture');

  // 2. Annotate failure path: both captureVisibleTab and CDP capture throw -> CS_ANNOTATE_HIDE STILL runs!
  mock.calls.tabsSendMessage.length = 0;
  mock.handlers.captureVisibleTab = () => {
    throw new Error('window minimized');
  };
  mock.handlers.debuggerSend = (_t, method) => {
    if (method === 'Page.captureScreenshot') throw new Error('CDP capture failed');
    return {};
  };
  await assert.rejects(captureTabScreenshot(tab, { annotate: true }), /CDP capture failed/);
  assert.ok(
    mock.calls.tabsSendMessage.some((c) => c.message.type === EXT_MSG_TYPES.CS_ANNOTATE_HIDE),
    'CS_ANNOTATE_HIDE MUST run in finally even when screenshot capture throws'
  );

  // 3. Element-cropped screenshot (`ref` + `padding`) clamps clip to viewport bounds
  mock.calls.debuggerSend.length = 0;
  mock.handlers.sendMessage = (_tabId, msg) => {
    if (msg.type === EXT_MSG_TYPES.CS_RESOLVE_REF) {
      return { ok: true, data: { cx: 10, cy: 10, rect: { x: 2, y: 3, width: 50, height: 40, cx: 27, cy: 23 } } };
    }
    return { ok: true };
  };
  mock.handlers.debuggerSend = (_t, method) => {
    if (method === 'Page.captureScreenshot') return { data: 'QUJD' };
    return {};
  };
  const cropRes = await captureTabScreenshot(tab, { ref: 'ref_1', padding: 10 });
  assert.equal(cropRes.base64, 'QUJD');
  const capCmd = mock.calls.debuggerSend.find((c) => c.method === 'Page.captureScreenshot');
  assert.equal(capCmd.params.clip.x, 0, 'x - padding clamped to 0');
  assert.equal(capCmd.params.clip.y, 0, 'y - padding clamped to 0');
  assert.equal(capCmd.params.clip.width, 62);
  assert.equal(capCmd.params.clip.height, 53);

  await detachAll();
});

test('readNetwork with includeBody:true captures & truncates text/JSON, skips binary, handles unavailable gracefully', async () => {
  mock.reset();
  await detachAll();

  const tabId = 61;
  // Trigger attach via an initial empty readNetwork
  await readNetwork(tabId, { limit: 10 });

  // Inject 3 network responses via CDP events: JSON (long), PNG (binary), text (evicted)
  const emitNet = (requestId, url, mimeType, status = 200) => {
    mock.events.debuggerEvent.emit({ tabId }, 'Network.requestWillBeSent', {
      requestId,
      timestamp: 1,
      type: 'XHR',
      request: { method: 'GET', url, headers: { Authorization: 'Bearer super-secret' } },
    });
    mock.events.debuggerEvent.emit({ tabId }, 'Network.responseReceived', {
      requestId,
      timestamp: 1.1,
      response: { status, statusText: 'OK', mimeType, headers: { 'Set-Cookie': 'sid=secret' } },
    });
  };
  emitNet('r_json', 'https://api.example.com/data', 'application/json; charset=utf-8');
  emitNet('r_png', 'https://api.example.com/logo.png', 'image/png');
  emitNet('r_gone', 'https://api.example.com/old', 'text/plain');

  mock.handlers.debuggerSend = (_t, method, params) => {
    if (method === 'Network.getResponseBody') {
      if (params.requestId === 'r_json') return { body: 'A'.repeat(200), base64Encoded: false };
      if (params.requestId === 'r_gone') throw new Error('No resource with given identifier found');
    }
    return {};
  };

  const res = await readNetwork(tabId, { includeBody: true, maxBodyChars: 100 });
  assert.equal(res.count, 3);
  const byId = Object.fromEntries(res.entries.map((e) => [e.requestId, e]));

  assert.equal(byId.r_json.body.length, 100);
  assert.equal(byId.r_json.bodyTruncated, true);
  assert.equal(byId.r_json.requestHeaders.Authorization, '[REDACTED]');
  assert.equal(byId.r_json.responseHeaders['Set-Cookie'], '[REDACTED]');

  assert.equal(byId.r_png.body, undefined);
  assert.equal(byId.r_png.bodySkipped, 'binary');

  assert.equal(byId.r_gone.body, undefined);
  assert.equal(byId.r_gone.bodySkipped, 'unavailable');

  await detachAll();
});

test('ReplayRecorder: ring-buffer capping, JSON/HTML export, and strict XSS escaping of untrusted strings', () => {
  const rec = new ReplayRecorder();
  assert.equal(rec.status().recording, false);
  // Steps ignored while not recording
  assert.equal(rec.recordStep({ action: 'chrome_click', ok: true }), null);

  rec.start({ maxFrames: 3, captureThumbnails: true });
  const xssTitle = '<script>alert("xss")</script>';
  const xssSummary = '</script><img src=x onerror=alert(1)> & "quotes"';
  rec.recordStep({ action: 'chrome_navigate', summary: 'step1', domain: 'a.test', ok: true, durationMs: 10 });
  rec.recordStep({ action: 'chrome_click', summary: 'step2', domain: 'a.test', ok: true, durationMs: 20 });
  rec.recordStep({ action: 'chrome_type', summary: 'step3', domain: 'a.test', ok: true, durationMs: 30 });
  // 4th frame evicts 1st due to maxFrames=3
  rec.recordStep({
    action: 'chrome_click',
    title: xssTitle,
    summary: xssSummary,
    domain: 'evil<script>.test',
    ok: false,
    errorCode: '<svg/onload=alert(2)>',
    durationMs: 40,
    thumbnailBase64: 'QUJD',
    thumbnailMimeType: 'image/jpeg',
  });

  const st = rec.status();
  assert.equal(st.recording, true);
  assert.equal(st.frameCount, 3, 'ring buffer must cap at maxFrames');

  const jsonExp = rec.export({ format: 'json' });
  assert.equal(jsonExp.format, 'json');
  assert.equal(jsonExp.frames.length, 3);
  assert.equal(jsonExp.frames[0].summary, 'step2', 'oldest frame evicted');

  const htmlExp = rec.export({ format: 'html' });
  assert.equal(htmlExp.format, 'html');
  assert.match(htmlExp.filename, /^antigravity-replay-.*\.html$/);
  assert.ok(/^<!doctype html>/i.test(htmlExp.html));

  // XSS security assertions: untrusted <script> / </script><img ...> / <svg/onload=...> MUST NEVER appear unescaped!
  assert.equal(htmlExp.html.includes(xssTitle), false, 'raw <script> title must be escaped in HTML export');
  assert.equal(htmlExp.html.includes('<img src=x onerror=alert(1)>'), false, 'raw <img> summary must be escaped');
  assert.equal(htmlExp.html.includes('<svg/onload=alert(2)>'), false, 'raw <svg> errorCode must be escaped');
  assert.equal(escapeHtml('<script>&"\''), '&lt;script&gt;&amp;&quot;&#39;');

  rec.stop();
  assert.equal(rec.status().recording, false);
  assert.equal(rec.status().frameCount, 3, 'stop preserves captured frames');
  rec.clear();
  assert.equal(rec.status().frameCount, 0);
});

test('single-hop DOM fast-path (click/type/hover/form_input) & lazy CDP domain enabling', async () => {
  mock.reset();
  await detachAll();

  try {
    // Lazy CDP domain enabling: plain attach enables Page only, avoiding Network/Runtime overhead until needed
    await ensureAttached(31, { awaitDomains: true });
    assert.ok(mock.calls.debuggerSend.some((c) => c.target?.tabId === 31 && c.method === 'Page.enable'));
    assert.equal(mock.calls.debuggerSend.some((c) => c.target?.tabId === 31 && c.method === 'Network.enable'), false);
    assert.equal(mock.calls.debuggerSend.some((c) => c.target?.tabId === 31 && c.method === 'Runtime.enable'), false);

    await readNetwork(31);
    assert.ok(mock.calls.debuggerSend.some((c) => c.target?.tabId === 31 && c.method === 'Network.enable'));
    await detachAll();

    mock.reset();
    globalThis.__ANTIGRAVITY_SW_SKIP_BOOT__ = true;
    if (!globalThis.chrome.alarms) {
      globalThis.chrome.alarms = { onAlarm: { addListener: () => {} }, create: () => {} };
    }
    const { dispatchAction, safety } = await import('../extension/background/service-worker.mjs');
    await safety.init();

    mock.handlers.sendMessage = (_tabId, msg) => {
      if (msg.type === EXT_MSG_TYPES.CS_DOM_CLICK) {
        return { ok: true, data: { x: 100, y: 50, ref: msg.ref || 'ref_9', method: 'dom', target: { tag: 'button', role: 'button', name: msg.text || 'Save' } } };
      }
      if (msg.type === EXT_MSG_TYPES.CS_DOM_HOVER) {
        return { ok: true, data: { x: 80, y: 40, ref: 'ref_10', method: 'dom' } };
      }
      if (msg.type === EXT_MSG_TYPES.CS_FORM_INPUT) {
        if (msg.allowActiveFallback) {
          return { ok: true, data: { ref: 'ref_11', tag: 'input', type: 'text', value: msg.value } };
        }
        return { ok: true, data: { ref: msg.ref || 'ref_12', tag: 'input', value: msg.value } };
      }
      if (msg.type === EXT_MSG_TYPES.CS_READ_PAGE) {
        return { ok: true, data: { viewport: { width: 1280, height: 800 }, totalElements: 1, truncated: false, tree: '[ref_9] button "Save"', elements: [{ ref: 'ref_9', role: 'button', name: 'Save', rect: { x: 80, y: 40, width: 40, height: 20, cx: 100, cy: 50 } }] } };
      }
      return { ok: true, data: {} };
    };

    // Single-hop click by text + post-click readPage without any debugger.attach
    const clickOut = await dispatchAction('d1', TOOL_NAMES.CLICK, { text: 'Save', readPage: true });
    assert.equal(clickOut.data.method, 'dom');
    assert.equal(clickOut.data.ref, 'ref_9');
    assert.ok(clickOut.data.page?.tree?.includes('Save'));
    assert.equal(mock.calls.debuggerAttach.length, 0, 'fast DOM click must not cold-attach chrome.debugger');

    // Single-hop type & hover without debugger.attach
    const typeOut = await dispatchAction('d2', TOOL_NAMES.TYPE, { text: 'fast' });
    assert.equal(typeOut.data.method, 'dom');
    const hoverOut = await dispatchAction('d3', TOOL_NAMES.HOVER, { text: 'Menu' });
    assert.equal(hoverOut.data.method, 'dom');
    assert.equal(mock.calls.debuggerAttach.length, 0, 'fast DOM type/hover must not cold-attach chrome.debugger');

    // Fallback to CDP when no editable DOM input is active
    mock.handlers.sendMessage = (_tabId, msg) => {
      if (msg.type === EXT_MSG_TYPES.CS_FORM_INPUT && msg.allowActiveFallback) {
        return { ok: false, error: { code: 'NO_ACTIVE_INPUT', message: 'No active input' } };
      }
      return { ok: true, data: {} };
    };
    const fallbackType = await dispatchAction('d4', TOOL_NAMES.TYPE, { text: 'canvas' });
    assert.equal(fallbackType.data.method, 'cdp');
    assert.equal(mock.calls.debuggerAttach.length, 1, 'fallback must attach debugger when DOM active input is absent');
  } finally {
    await detachAll();
  }
});
