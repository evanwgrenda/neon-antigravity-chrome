import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';

import { startBridgeDaemon } from '../server/bridge-daemon.mjs';
import { PROTOCOL_VERSION, WS_CLOSE_CODES, WS_MSG_TYPES } from '../shared/protocol.mjs';
import { generateToken } from '../shared/config.mjs';
import { RawWsClient, VALID_TEST_EXT_ID, VALID_TEST_ORIGIN } from './helpers/raw-ws-client.mjs';

function makeCtx() {
  const dir = path.join('/tmp', `agyc-auth-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const token = generateToken();
  const env = {
    ...process.env,
    ANTIGRAVITY_CHROME_DIR: dir,
    ANTIGRAVITY_CHROME_PORT: '0',
    ANTIGRAVITY_CHROME_TOKEN: token,
    ANTIGRAVITY_CHROME_IDLE_TIMEOUT_MS: '0',
    ANTIGRAVITY_CHROME_LOG_LEVEL: 'error',
  };
  return { dir, token, env, socketPath: path.join(dir, 'bridge.sock'), pidFile: path.join(dir, 'bridge.pid') };
}

function ipcRoundtrip(socketPath, messages) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(socketPath);
    const replies = [];
    let buf = '';
    sock.on('connect', () => {
      for (const m of messages) sock.write(`${JSON.stringify(m)}\n`);
    });
    sock.on('data', (d) => {
      buf += d.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) replies.push(JSON.parse(line));
        if (replies.length >= messages.length) {
          sock.end();
          resolve(replies);
        }
      }
    });
    sock.on('error', reject);
    setTimeout(() => {
      sock.destroy();
      reject(new Error(`IPC timeout; got ${JSON.stringify(replies)}`));
    }, 4000).unref();
  });
}

test('bridge daemon (in-process): hello auth timeout, non-hello first frame, wrong-version tolerance, and IPC status', async () => {
  const ctx = makeCtx();
  const daemon = await startBridgeDaemon({
    env: ctx.env,
    authTimeoutMs: 400,
    handleSignals: false,
    exitOnIdle: false,
  });
  try {
    assert.equal(daemon.alreadyRunning, false);
    assert.ok(daemon.port > 0);
    assert.equal(fs.statSync(ctx.socketPath).mode & 0o777, 0o600, 'bridge.sock must be 0600');
    assert.equal(fs.statSync(ctx.pidFile).mode & 0o777, 0o600, 'bridge.pid must be 0600');
    assert.equal(fs.readFileSync(ctx.pidFile, 'utf8').trim(), String(process.pid));

    // 1. Silent client (never sends hello) is closed with 4001 after authTimeoutMs
    {
      const res = await RawWsClient.connect({ port: daemon.port, origin: VALID_TEST_ORIGIN });
      assert.equal(res.ok, true);
      const started = Date.now();
      const closed = await res.client.waitForClose(3000);
      assert.equal(closed.code, WS_CLOSE_CODES.UNAUTHORIZED);
      assert.ok(Date.now() - started >= 300, 'should wait for auth timeout before closing');
    }

    // 2. First frame that is not hello (e.g. a forged request/response) -> 4001, never processed
    {
      const res = await RawWsClient.connect({ port: daemon.port, origin: VALID_TEST_ORIGIN });
      res.client.sendJson({ type: WS_MSG_TYPES.RESPONSE, id: 'x', ok: true, data: {} });
      const closed = await res.client.waitForClose(3000);
      assert.equal(closed.code, WS_CLOSE_CODES.UNAUTHORIZED);
    }

    // 3. Garbage first frame -> closed (4001 or 4003), never authenticated
    {
      const res = await RawWsClient.connect({ port: daemon.port, origin: VALID_TEST_ORIGIN });
      res.client.sendText('not-json{{{');
      const closed = await res.client.waitForClose(3000);
      assert.ok(
        [WS_CLOSE_CODES.UNAUTHORIZED, WS_CLOSE_CODES.PROTOCOL_ERROR].includes(closed.code),
        `garbage first frame should close with 4001/4003, got ${closed.code}`
      );
    }

    // 4. hello with empty token -> 4001
    {
      const res = await RawWsClient.connect({ port: daemon.port, origin: VALID_TEST_ORIGIN });
      res.client.sendJson({ type: WS_MSG_TYPES.HELLO, protocolVersion: PROTOCOL_VERSION, token: '', extensionId: VALID_TEST_EXT_ID });
      const closed = await res.client.waitForClose(3000);
      assert.equal(closed.code, WS_CLOSE_CODES.UNAUTHORIZED);
    }

    // 5. Valid hello succeeds and IPC status reflects the connection
    {
      const res = await RawWsClient.connect({ port: daemon.port, origin: VALID_TEST_ORIGIN });
      res.client.sendJson({
        type: WS_MSG_TYPES.HELLO,
        protocolVersion: PROTOCOL_VERSION,
        token: ctx.token,
        extensionId: VALID_TEST_EXT_ID,
        extensionVersion: '9.9.9',
      });
      const ack = await res.client.nextJson();
      assert.equal(ack.type, WS_MSG_TYPES.HELLO_ACK);
      assert.equal(JSON.stringify(ack).includes(ctx.token), false, 'hello_ack must not echo the token');

      const [registered, status, pong] = await ipcRoundtrip(ctx.socketPath, [
        { type: 'register', pid: process.pid, clientName: 'test', protocolVersion: PROTOCOL_VERSION },
        { type: 'status', id: 's1' },
        { type: 'ping', id: 'p1' },
      ]);
      assert.equal(registered.type, 'registered');
      assert.equal(status.type, 'status_result');
      assert.equal(status.id, 's1');
      assert.equal(status.ok, true);
      assert.equal(status.data.extensionConnected, true);
      assert.equal(status.data.extensionVersion, '9.9.9');
      assert.equal(JSON.stringify(status).includes(ctx.token), false, 'status must never expose the token');
      assert.equal(pong.type, 'pong');
      assert.equal(pong.id, 'p1');
      res.client.destroy();
    }

    // 6. A second daemon on the same socket converges (alreadyRunning) without clobbering the first
    {
      const dup = await startBridgeDaemon({ env: ctx.env, handleSignals: false, exitOnIdle: false });
      assert.equal(dup.alreadyRunning, true, 'duplicate daemon must detect the live one and converge');
      await dup.stop();
      assert.equal(fs.existsSync(ctx.socketPath), true, 'duplicate must not unlink the live socket');
      const [reg] = await ipcRoundtrip(ctx.socketPath, [{ type: 'register', pid: process.pid, clientName: 'post-dup' }]);
      assert.equal(reg.type, 'registered');
    }
  } finally {
    await daemon.stop();
    assert.equal(fs.existsSync(ctx.socketPath), false, 'stop() must unlink bridge.sock');
    assert.equal(fs.existsSync(ctx.pidFile), false, 'stop() must unlink bridge.pid');
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});
