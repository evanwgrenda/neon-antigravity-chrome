import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn } from 'node:child_process';

import {
  PROTOCOL_VERSION,
  MCP_PROTOCOL_VERSION,
  ERROR_CODES,
  WS_CLOSE_CODES,
  WS_MSG_TYPES,
  EXTENSION_EVENTS,
  TOOLS,
} from '../shared/protocol.mjs';
import { rawHttpRequest } from './helpers/raw-ws-client.mjs';
import {
  makeShortTmpEnv,
  killPidSafely,
  waitForPidExit,
  McpTestClient,
  connectMockExtension,
} from './helpers/mcp-harness.mjs';

void PROTOCOL_VERSION;

test('full E2E: MCP stdio -> auto-started bridge -> WS auth/replacement -> tool roundtrips -> concurrency -> pause -> shutdown', async () => {
  const ctx = makeShortTmpEnv();
  const mcp1 = new McpTestClient(ctx.env);
  let mcp2 = null;
  let ext1 = null;
  let ext2 = null;
  let bridgePid = null;
  const cleanup = { exitInfo: null, sockLeft: false, pidLeft: false };

  try {
    // 1. MCP initialize, ping, tools/list, JSON-RPC error codes
    const initRes = await mcp1.initialize();
    assert.equal(initRes.result.protocolVersion, MCP_PROTOCOL_VERSION);
    assert.equal(initRes.result.serverInfo.name, 'antigravity-chrome');

    const pingRes = await mcp1.request('ping');
    assert.deepEqual(pingRes.result, {});

    const listRes = await mcp1.request('tools/list');
    assert.equal(listRes.result.tools.length, TOOLS.length);
    assert.equal(listRes.result.tools.length, 30);
    assert.ok(listRes.result.tools.some((t) => t.name === 'chrome_batch'), 'tools/list must include chrome_batch');
    assert.ok(listRes.result.tools.some((t) => t.name === 'chrome_request_handoff'), 'tools/list must include chrome_request_handoff');

    const unknownMethod = await mcp1.request('nonexistent/method');
    assert.equal(unknownMethod.error.code, -32601);

    const parseErr = await mcp1.sendRawLineExpectNullIdError('{not valid json');
    assert.equal(parseErr.error.code, -32700);

    // 2. chrome_status auto-starts bridge-daemon & reports ephemeral port + disconnected extension
    const statusBefore = await mcp1.callTool('chrome_status', {});
    assert.equal(statusBefore.result.isError, undefined, `chrome_status should auto-start bridge, got: ${statusBefore.result.content?.[0]?.text}`);
    const sBefore = JSON.parse(statusBefore.result.content[0].text);
    assert.equal(sBefore.bridgeConnected, true);
    assert.equal(sBefore.extensionConnected, false);
    assert.ok(Number.isInteger(sBefore.bridgePid) && sBefore.bridgePid > 1);
    assert.ok(Number.isInteger(sBefore.port) && sBefore.port > 0, `Bridge must report bound ephemeral port, got ${sBefore.port}`);
    bridgePid = sBefore.bridgePid;
    const port = sBefore.port;

    // Socket permissions should be 0600
    assert.equal(fs.statSync(ctx.socketPath).mode & 0o777, 0o600, 'bridge.sock must be mode 0600');

    // /health returns JSON, no CORS, never exposes token
    const healthRes = await rawHttpRequest({ port, path: '/health' });
    assert.equal(healthRes.statusCode, 200);
    assert.equal(healthRes.headers['access-control-allow-origin'], undefined);
    assert.equal(healthRes.body.includes(ctx.token), false);
    const healthJson = JSON.parse(healthRes.body);
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.extensionConnected, false);

    // Calling a browser tool before extension connects -> EXTENSION_NOT_CONNECTED
    const noExtRes = await mcp1.callTool('chrome_tabs_list', {});
    assert.equal(noExtRes.result.isError, true);
    assert.equal(JSON.parse(noExtRes.result.content[0].text).error, ERROR_CODES.EXTENSION_NOT_CONNECTED);

    // 3. Invalid auth token closes with 4001
    const badExt = await connectMockExtension(port, 'wrong-token-value');
    const badClose = await badExt.waitForClose();
    assert.equal(badClose.code, WS_CLOSE_CODES.UNAUTHORIZED);

    // 4. Valid extension authenticates & receives hello_ack
    ext1 = await connectMockExtension(port, ctx.token);
    const ack1 = await ext1.nextJson();
    assert.equal(ack1.type, WS_MSG_TYPES.HELLO_ACK);
    assert.equal(ack1.protocolVersion, PROTOCOL_VERSION);

    // Heartbeat ping -> pong
    ext1.sendJson({ type: WS_MSG_TYPES.PING, ts: 12345 });
    const pong = await ext1.nextJson();
    assert.equal(pong.type, WS_MSG_TYPES.PONG);
    assert.equal(pong.ts, 12345);
    assert.equal(typeof pong.serverTs, 'number');

    const statusAfter = await mcp1.callTool('chrome_status', {});
    const sAfter = JSON.parse(statusAfter.result.content[0].text);
    assert.equal(sAfter.extensionConnected, true);
    assert.equal(sAfter.extensionVersion, '0.1.0');
    assert.equal(sAfter.paused, false);

    // 5. Reconnect replacement: new authenticated extension replaces old one with close code 4002
    ext2 = await connectMockExtension(port, ctx.token, { extensionVersion: '0.1.1' });
    const ack2 = await ext2.nextJson();
    assert.equal(ack2.type, WS_MSG_TYPES.HELLO_ACK);
    const replacedClose = await ext1.waitForClose();
    assert.equal(replacedClose.code, WS_CLOSE_CODES.REPLACED);
    ext1 = null;

    // 6. Invalid args rejected at MCP layer with INVALID_PARAMS without bothering extension
    const badArgs = await mcp1.callTool('chrome_click', {});
    assert.equal(badArgs.result.isError, true);
    assert.equal(JSON.parse(badArgs.result.content[0].text).error, ERROR_CODES.INVALID_PARAMS);

    // 7. End-to-end tool roundtrips: chrome_read_page, chrome_click, chrome_screenshot (MCP image block)
    const readPromise = mcp1.callTool('chrome_read_page', { filter: 'interactive' });
    const readReq = await ext2.nextJson();
    assert.equal(readReq.type, WS_MSG_TYPES.REQUEST);
    assert.equal(readReq.action, 'chrome_read_page');
    ext2.sendJson({
      type: WS_MSG_TYPES.RESPONSE,
      id: readReq.id,
      ok: true,
      data: { tabId: 10, url: 'https://example.com', tree: '[ref_1] button "Go"', elements: [{ ref: 'ref_1' }] },
      durationMs: 12,
    });
    const readRes = await readPromise;
    assert.equal(readRes.result.isError, undefined);
    assert.equal(JSON.parse(readRes.result.content[0].text).tabId, 10);

    const clickPromise = mcp1.callTool('chrome_click', { ref: 'ref_1' });
    const clickReq = await ext2.nextJson();
    assert.equal(clickReq.action, 'chrome_click');
    assert.equal(clickReq.params.ref, 'ref_1');
    ext2.sendJson({
      type: WS_MSG_TYPES.RESPONSE,
      id: clickReq.id,
      ok: true,
      data: { tabId: 10, x: 100, y: 200, ref: 'ref_1', method: 'cdp' },
    });
    const clickRes = await clickPromise;
    assert.equal(JSON.parse(clickRes.result.content[0].text).method, 'cdp');

    const fakePngB64 = Buffer.from('fake-png-bytes-for-test').toString('base64');
    const shotPromise = mcp1.callTool('chrome_screenshot', { format: 'png' });
    const shotReq = await ext2.nextJson();
    assert.equal(shotReq.action, 'chrome_screenshot');
    ext2.sendJson({
      type: WS_MSG_TYPES.RESPONSE,
      id: shotReq.id,
      ok: true,
      data: {
        base64: fakePngB64,
        mimeType: 'image/png',
        tabId: 10,
        url: 'https://example.com',
        width: 1440,
        height: 900,
        devicePixelRatio: 2,
        fullPage: false,
        method: 'captureVisibleTab',
      },
    });
    const shotRes = await shotPromise;
    assert.equal(shotRes.result.isError, undefined);
    assert.equal(shotRes.result.content.length, 2);
    assert.deepEqual(shotRes.result.content[0], {
      type: 'image',
      data: fakePngB64,
      mimeType: 'image/png',
    });
    const shotMeta = JSON.parse(shotRes.result.content[1].text);
    assert.equal(shotMeta.width, 1440);
    assert.equal('base64' in shotMeta, false);

    // 7b. chrome_batch: one MCP call -> exactly one WS request carrying all steps; invalid batches never reach the extension
    const nestedBatch = await mcp1.callTool('chrome_batch', { steps: [{ action: 'chrome_batch', params: { steps: [] } }] });
    assert.equal(nestedBatch.result.isError, true);
    assert.equal(JSON.parse(nestedBatch.result.content[0].text).error, ERROR_CODES.INVALID_PARAMS);
    const batchSteps = [
      { action: 'chrome_click', params: { ref: 'ref_1' } },
      { action: 'chrome_type', params: { text: 'hello' } },
      { action: 'chrome_key', params: { key: 'Enter' } },
      { action: 'chrome_read_page', params: { viewportOnly: true } },
    ];
    const batchPromise = mcp1.callTool('chrome_batch', { tabId: 10, steps: batchSteps });
    const batchReq = await ext2.nextJson();
    assert.equal(batchReq.type, WS_MSG_TYPES.REQUEST);
    assert.equal(batchReq.action, 'chrome_batch', 'invalid nested batch must not have been forwarded; next request is the valid batch');
    assert.equal(batchReq.params.tabId, 10);
    assert.deepEqual(batchReq.params.steps.map((s) => s.action), batchSteps.map((s) => s.action));
    assert.ok(batchReq.timeoutMs >= 30000, `batch request timeout should be at least the default action timeout, got ${batchReq.timeoutMs}`);
    ext2.sendJson({
      type: WS_MSG_TYPES.RESPONSE,
      id: batchReq.id,
      ok: true,
      data: { tabId: 10, completed: 4, total: 4, results: batchSteps.map((s, i) => ({ index: i, action: s.action, ok: true })) },
    });
    const batchRes = await batchPromise;
    assert.equal(batchRes.result.isError, undefined);
    assert.equal(JSON.parse(batchRes.result.content[0].text).results.length, 4);

    // 8. Multi-session concurrency: 2nd MCP client shares the exact same bridge daemon
    mcp2 = new McpTestClient(ctx.env);
    await mcp2.initialize();
    const s2 = JSON.parse((await mcp2.callTool('chrome_status', {})).result.content[0].text);
    assert.equal(s2.bridgePid, bridgePid, 'Both MCP sessions must share the same bridge daemon PID');

    const p1 = mcp1.callTool('chrome_get_page_text', { maxChars: 1000 });
    const p2 = mcp2.callTool('chrome_find', { query: 'Pricing' });
    const reqA = await ext2.nextJson();
    const reqB = await ext2.nextJson();
    // Reply out of order (reqB first, then reqA) to verify correlation
    ext2.sendJson({ type: WS_MSG_TYPES.RESPONSE, id: reqB.id, ok: true, data: { source: reqB.action } });
    ext2.sendJson({ type: WS_MSG_TYPES.RESPONSE, id: reqA.id, ok: true, data: { source: reqA.action } });

    const [res1, res2] = await Promise.all([p1, p2]);
    assert.equal(JSON.parse(res1.result.content[0].text).source, 'chrome_get_page_text');
    assert.equal(JSON.parse(res2.result.content[0].text).source, 'chrome_find');

    // 9. confirmation_requested extends timeout past short action timeout
    const jsPromise = mcp1.callTool('chrome_javascript', { code: '1+1', timeoutMs: 600 });
    const jsReq = await ext2.nextJson();
    ext2.sendJson({
      type: WS_MSG_TYPES.EVENT,
      event: EXTENSION_EVENTS.CONFIRMATION_REQUESTED,
      payload: {
        requestId: jsReq.id,
        action: 'chrome_javascript',
        summary: 'Run JS on example.com',
        domain: 'example.com',
        expiresAt: Date.now() + 60_000,
      },
    });
    // Wait longer than 600ms to prove the bridge extended the timeout!
    await new Promise((r) => setTimeout(r, 900));
    ext2.sendJson({
      type: WS_MSG_TYPES.RESPONSE,
      id: jsReq.id,
      ok: true,
      data: { tabId: 10, result: 2, type: 'number', method: 'cdp' },
    });
    const jsRes = await jsPromise;
    assert.equal(jsRes.result.isError, undefined);
    assert.equal(JSON.parse(jsRes.result.content[0].text).result, 2);

    // 10. state_update paused:true aborts in-flight request with PAUSED_BY_USER
    const inflightPromise = mcp1.callTool('chrome_tabs_list', {});
    const inflightReq = await ext2.nextJson();
    assert.equal(inflightReq.action, 'chrome_tabs_list');
    ext2.sendJson({
      type: WS_MSG_TYPES.EVENT,
      event: EXTENSION_EVENTS.STATE_UPDATE,
      payload: { paused: true },
    });
    const abortedRes = await inflightPromise;
    assert.equal(abortedRes.result.isError, true);
    assert.equal(JSON.parse(abortedRes.result.content[0].text).error, ERROR_CODES.PAUSED_BY_USER);

    // Subsequent tool call while paused immediately returns PAUSED_BY_USER
    const blockedWhilePaused = await mcp1.callTool('chrome_tabs_list', {});
    assert.equal(blockedWhilePaused.result.isError, true);
    assert.equal(JSON.parse(blockedWhilePaused.result.content[0].text).error, ERROR_CODES.PAUSED_BY_USER);

    // chrome_status still succeeds and reports paused: true
    const pausedStatus = JSON.parse((await mcp1.callTool('chrome_status', {})).result.content[0].text);
    assert.equal(pausedStatus.paused, true);

    // Resume via state_update paused:false
    ext2.sendJson({
      type: WS_MSG_TYPES.EVENT,
      event: EXTENSION_EVENTS.STATE_UPDATE,
      payload: { paused: false },
    });
    await new Promise((r) => setTimeout(r, 50));

    // 11. Extension disconnect aborts in-flight request with EXTENSION_NOT_CONNECTED
    const dropPromise = mcp1.callTool('chrome_tabs_list', {});
    await ext2.nextJson();
    ext2.destroy();
    ext2 = null;
    const dropRes = await dropPromise;
    assert.equal(dropRes.result.isError, true);
    assert.equal(JSON.parse(dropRes.result.content[0].text).error, ERROR_CODES.EXTENSION_NOT_CONNECTED);

    // Verify stdout never had stray non-JSON output
    assert.deepEqual(mcp1.stdoutInvalidLines, [], 'mcp-server stdout must only contain valid JSON-RPC lines');
    assert.deepEqual(mcp2.stdoutInvalidLines, [], 'mcp-server #2 stdout must only contain valid JSON-RPC lines');
  } finally {
    if (ext1) ext1.destroy();
    if (ext2) ext2.destroy();
    await mcp1.close();
    if (mcp2) await mcp2.close();
    // Fall back to bridge.pid so a mid-test failure never leaks a daemon process
    if (!bridgePid) {
      try {
        bridgePid = Number(fs.readFileSync(ctx.pidFile, 'utf8').trim()) || null;
      } catch {
        bridgePid = null;
      }
    }
    if (bridgePid) {
      killPidSafely(bridgePid);
      cleanup.exitInfo = await waitForPidExit(bridgePid);
    }
    cleanup.sockLeft = fs.existsSync(ctx.socketPath);
    cleanup.pidLeft = fs.existsSync(ctx.pidFile);
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }

  // Only reached when the main flow passed: verify prompt SIGTERM exit + socket/pid cleanup
  assert.equal(cleanup.exitInfo?.eperm ?? false, false, 'test process could not signal bridge-daemon (EPERM); run tests outside restrictive sandboxes');
  assert.equal(cleanup.exitInfo?.killed ?? false, false, `bridge-daemon did not exit within 3s of SIGTERM (needed SIGKILL). exitInfo=${JSON.stringify(cleanup.exitInfo)}`);
  assert.equal(cleanup.sockLeft, false, `bridge-daemon should unlink bridge.sock on SIGTERM. exitInfo=${JSON.stringify(cleanup.exitInfo)}`);
  assert.equal(cleanup.pidLeft, false, 'bridge-daemon should unlink bridge.pid on SIGTERM');
});

test('stale Unix socket recovery: dead PID + leftover bridge.sock recovers cleanly on auto-start', async () => {
  const ctx = makeShortTmpEnv();
  let mcp = null;
  let bridgePid = null;

  try {
    // Create a leftover Unix socket file (listen then force-close/unlink? Wait: on macOS server.close() unlinks sock,
    // so create a bound socket in a child process killed with SIGKILL, OR write a dummy stale socket file via net.createServer
    // and copy/leave it, actually SIGKILLing a tiny node listener leaves a real stale AF_UNIX socket inode!)
    const staleChild = spawn(
      process.execPath,
      [
        '-e',
        `import('node:net').then(net => { const s = net.createServer(); s.listen(${JSON.stringify(ctx.socketPath)}, () => process.stdout.write('READY\\n')); });`,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    await new Promise((resolve, reject) => {
      staleChild.stdout.once('data', resolve);
      staleChild.once('exit', (c) => reject(new Error(`Stale helper exited early: ${c}`)));
    });
    const deadPid = staleChild.pid;
    staleChild.kill('SIGKILL');
    await waitForPidExit(deadPid);

    assert.equal(fs.existsSync(ctx.socketPath), true, 'Stale socket file should remain after SIGKILL');
    fs.writeFileSync(ctx.pidFile, `${deadPid}\n`, { mode: 0o600 });

    // Now spawn MCP server and invoke chrome_status -> bridge-client must clean stale socket & start live daemon!
    mcp = new McpTestClient(ctx.env);
    await mcp.initialize();
    const res = await mcp.callTool('chrome_status', {});
    assert.equal(res.result.isError, undefined, `chrome_status after stale socket should succeed, got: ${res.result.content?.[0]?.text}`);
    const status = JSON.parse(res.result.content[0].text);
    assert.equal(status.bridgeConnected, true);
    assert.notEqual(status.bridgePid, deadPid);
    bridgePid = status.bridgePid;
  } finally {
    if (mcp) await mcp.close();
    if (!bridgePid) {
      try {
        const p = Number(fs.readFileSync(ctx.pidFile, 'utf8').trim());
        bridgePid = Number.isInteger(p) && p > 1 ? p : null;
      } catch {
        bridgePid = null;
      }
    }
    if (bridgePid) {
      killPidSafely(bridgePid);
      await waitForPidExit(bridgePid);
    }
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});
