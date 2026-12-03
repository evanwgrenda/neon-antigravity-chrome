import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { WsServer, computeWebSocketAccept } from '../server/ws-server.mjs';
import { WS_CLOSE_CODES, MAX_WS_PAYLOAD_BYTES } from '../shared/protocol.mjs';
import {
  RawWsClient,
  rawHttpRequest,
  buildWsFrame,
  VALID_TEST_ORIGIN,
} from './helpers/raw-ws-client.mjs';

const SECRET_TOKEN = crypto.randomBytes(32).toString('hex');

async function startEchoServer() {
  const server = new WsServer({
    host: '127.0.0.1',
    port: 0,
    // Deliberately return a token field to prove /health strips it (defense in depth)
    getHealth: () => ({ ok: true, protocolVersion: '1.0.0', token: SECRET_TOKEN, authToken: SECRET_TOKEN }),
  });
  server.on('connection', (conn) => {
    conn.on('message', (data, isBinary) => {
      if (isBinary) {
        conn.send(data);
      } else if (data === '__close_4004__') {
        conn.close(WS_CLOSE_CODES.SERVER_SHUTDOWN, 'bye');
      } else {
        conn.send(data);
      }
    });
  });
  const info = await server.listen();
  assert.equal(info.host, '127.0.0.1');
  assert.ok(info.port > 0, 'ephemeral port must be assigned');
  return { server, port: info.port };
}

async function openClient(port) {
  const res = await RawWsClient.connect({ port, origin: VALID_TEST_ORIGIN });
  assert.equal(res.ok, true, `expected 101 upgrade, got ${res.statusCode}`);
  return res.client;
}

test('computeWebSocketAccept matches RFC 6455 sample', () => {
  // RFC 6455 §1.3 example
  assert.equal(computeWebSocketAccept('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
});

test('WsServer: upgrade, origin/path enforcement, and /health hygiene', async (t) => {
  const { server, port } = await startEchoServer();
  t.after(() => server.close());

  // Valid chrome-extension origin upgrades (101) and echoes
  const client = await openClient(port);
  client.sendText('hello');
  assert.equal(await client.nextMessage(), 'hello');
  client.destroy();

  // Forbidden origins -> 403
  const badOrigins = [
    undefined, // missing Origin header
    'null',
    'http://127.0.0.1:3000',
    'https://evil.example.com',
    'file://',
    `chrome-extension://${'a'.repeat(31)}`,
    `chrome-extension://${'A'.repeat(32)}`,
    `chrome-extension://${'z'.repeat(32)}`,
    `chrome-extension://${'a'.repeat(32)}.evil.com`,
  ];
  for (const origin of badOrigins) {
    const res = await RawWsClient.connect({ port, origin: origin ?? null });
    assert.equal(res.ok, false, `origin ${origin} must be rejected`);
    assert.equal(res.statusCode, 403, `origin ${origin} must get 403, got ${res.statusCode}`);
  }

  // Wrong path -> 404 (even with valid origin)
  for (const p of ['/', '/websocket', '/ws/', '/ws?token=x']) {
    const res = await RawWsClient.connect({ port, path: p, origin: VALID_TEST_ORIGIN });
    assert.equal(res.ok, false);
    assert.equal(res.statusCode, 404, `path ${p} must get 404, got ${res.statusCode}`);
  }

  // /health: JSON, no CORS, never leaks token
  const health = await rawHttpRequest({ port, path: '/health', headers: { Origin: 'https://evil.example.com' } });
  assert.equal(health.statusCode, 200);
  assert.equal(health.headers['access-control-allow-origin'], undefined, '/health must not send CORS headers');
  assert.equal(health.body.includes(SECRET_TOKEN), false, '/health must never expose the auth token');
  const parsed = JSON.parse(health.body);
  assert.equal(parsed.ok, true);
  assert.equal('token' in parsed, false);
  assert.equal('authToken' in parsed, false);

  // Unknown HTTP path -> 404
  const nf = await rawHttpRequest({ port, path: '/config' });
  assert.equal(nf.statusCode, 404);
  assert.equal(nf.body.includes(SECRET_TOKEN), false);
});

test('WsServer: RFC 6455 framing — masking, 7/16/64-bit lengths, fragmentation, ping/pong, close', async (t) => {
  const { server, port } = await startEchoServer();
  t.after(() => server.close());

  // 7-bit, 16-bit, and 64-bit payload lengths round-trip
  {
    const client = await openClient(port);
    const small = 'x'.repeat(100); // 7-bit length
    const medium = 'm'.repeat(5000); // 16-bit length
    const large = 'L'.repeat(70_000); // 64-bit length (> 65535)
    client.sendText(small);
    assert.equal(await client.nextMessage(), small);
    client.sendText(medium);
    assert.equal(await client.nextMessage(), medium);
    client.sendText(large);
    assert.equal(await client.nextMessage(), large);

    // Binary frame echo
    const bin = crypto.randomBytes(300);
    client.sendRaw(buildWsFrame({ opcode: 0x2, payload: bin }));
    const echoedBin = await client.nextMessage();
    assert.ok(Buffer.isBuffer(echoedBin));
    assert.equal(Buffer.compare(echoedBin, bin), 0);

    // Server -> client frames must be unmasked; verify via raw frame inspection
    client.clearFrames();
    client.sendText('frame-check');
    const frame = await client.nextFrame((f) => f.opcode === 0x1);
    assert.equal(frame.masked, false, 'server frames must not be masked');
    assert.equal(frame.payload.toString('utf8'), 'frame-check');
    client.destroy();
  }

  // Multi-frame continuation reassembly (>128KB "screenshot") with an interleaved Ping control frame
  {
    const client = await openClient(port);
    const big = crypto.randomBytes(150 * 1024).toString('base64'); // ~200KB of base64 text
    const buf = Buffer.from(big, 'utf8');
    const a = buf.subarray(0, 60_000);
    const b = buf.subarray(60_000, 140_000);
    const c = buf.subarray(140_000);
    client.sendRaw(buildWsFrame({ fin: false, opcode: 0x1, payload: a }));
    client.sendRaw(buildWsFrame({ fin: false, opcode: 0x0, payload: b }));
    client.sendRaw(buildWsFrame({ fin: true, opcode: 0x9, payload: Buffer.from('mid') })); // control frames may interleave
    client.sendRaw(buildWsFrame({ fin: true, opcode: 0x0, payload: c }));
    const pong = await client.nextFrame((f) => f.opcode === 0xA);
    assert.equal(pong.payload.toString('utf8'), 'mid');
    const reassembled = await client.nextMessage(10_000);
    assert.equal(reassembled.length, big.length);
    assert.equal(reassembled, big);
    client.destroy();
  }

  // Ping -> Pong echoes payload
  {
    const client = await openClient(port);
    client.sendPing(Buffer.from('keepalive-123'));
    const pong = await client.nextFrame((f) => f.opcode === 0xA);
    assert.equal(pong.payload.toString('utf8'), 'keepalive-123');
    client.destroy();
  }

  // Close handshake: client close 1000 -> server echoes close 1000 and ends the socket
  {
    const client = await openClient(port);
    client.sendClose(1000, 'done');
    const closeFrame = await client.nextFrame((f) => f.opcode === 0x8);
    assert.equal(closeFrame.payload.readUInt16BE(0), 1000);
    await client.waitForClose();
  }

  // Server-initiated close with app code 4004
  {
    const client = await openClient(port);
    client.sendText('__close_4004__');
    const closed = await client.waitForClose();
    assert.equal(closed.code, WS_CLOSE_CODES.SERVER_SHUTDOWN);
  }

  // Unmasked client frame -> close 1002 (protocol error)
  {
    const client = await openClient(port);
    client.sendRaw(buildWsFrame({ opcode: 0x1, payload: Buffer.from('unmasked'), masked: false }));
    const closed = await client.waitForClose();
    assert.equal(closed.code, 1002);
  }

  // Unexpected continuation frame -> 1002
  {
    const client = await openClient(port);
    client.sendRaw(buildWsFrame({ fin: true, opcode: 0x0, payload: Buffer.from('orphan') }));
    const closed = await client.waitForClose();
    assert.equal(closed.code, 1002);
  }

  // Declared payload > MAX_WS_PAYLOAD_BYTES (32 MiB) -> close 1009 before buffering body
  {
    const client = await openClient(port);
    const headerOnly = buildWsFrame({
      opcode: 0x1,
      payload: Buffer.alloc(0),
      declaredLength: MAX_WS_PAYLOAD_BYTES + 1,
      forceLenBits: 64,
    });
    client.sendRaw(headerOnly);
    const closed = await client.waitForClose();
    assert.equal(closed.code, 1009);
  }

  // Fragmented message whose total exceeds the cap -> 1009
  {
    const capped = new WsServer({ host: '127.0.0.1', port: 0, maxPayloadBytes: 64 * 1024 });
    capped.on('connection', () => {});
    const { port: cport } = await capped.listen();
    try {
      const client = await openClient(cport);
      client.sendRaw(buildWsFrame({ fin: false, opcode: 0x1, payload: Buffer.alloc(40 * 1024, 0x61) }));
      client.sendRaw(buildWsFrame({ fin: true, opcode: 0x0, payload: Buffer.alloc(40 * 1024, 0x61) }));
      const closed = await client.waitForClose();
      assert.equal(closed.code, 1009);
    } finally {
      await capped.close();
    }
  }
});

test('WsServer disables Nagle (setNoDelay(true)) on every accepted WebSocket socket', async (t) => {
  const net = await import('node:net');
  const original = net.Socket.prototype.setNoDelay;
  const calls = [];
  net.Socket.prototype.setNoDelay = function patched(noDelay) {
    calls.push({ localPort: this.localPort, noDelay: noDelay === undefined ? true : Boolean(noDelay) });
    return original.apply(this, arguments);
  };
  t.after(() => {
    net.Socket.prototype.setNoDelay = original;
  });

  const { server, port } = await startEchoServer();
  t.after(() => server.close());
  const client = await openClient(port);
  client.sendText('nagle');
  assert.equal(await client.nextMessage(), 'nagle');
  const serverSide = calls.filter((c) => c.localPort === port);
  assert.ok(serverSide.length >= 1, 'server-side WS socket must call setNoDelay');
  assert.ok(serverSide.every((c) => c.noDelay === true), 'setNoDelay must be enabled (true)');
  client.destroy();
});

test('WsServer.close() closes active clients with 4004 and releases the port', async () => {
  const { server, port } = await startEchoServer();
  const client = await openClient(port);
  await server.close();
  const closed = await client.waitForClose();
  assert.equal(closed.code, WS_CLOSE_CODES.SERVER_SHUTDOWN);
  await assert.rejects(rawHttpRequest({ port, path: '/health' }), (err) => err.code === 'ECONNREFUSED');
});
